import {
  ChartBarIcon,
  ClockIcon,
  FlagIcon,
  PresentationChartLineIcon,
  TrendingUpIcon,
  UserCircleIcon,
  UserGroupIcon,
  ViewListIcon,
} from '@heroicons/react/outline'
import { useState } from 'react'
import {
  matchesTemplate,
  type ReplayTemplate,
  type ReplaySettings,
} from './templates'

const icons = {
  story: PresentationChartLineIcon,
  quick: ClockIcon,
  trader: UserCircleIcon,
  log: ViewListIcon,
  turns: TrendingUpIcon,
  crowd: UserGroupIcon,
  match: FlagIcon,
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
  // Three templates use history mode. Keep the starting point visible
  // when the creator adjusts a setting such as the length.
  const [last, setLast] = useState<ReplayTemplate['id']>('story')
  const exact = choices.find((item) =>
    matchesTemplate(settings, item, singleAnswer)
  )
  const current =
    exact ??
    choices.find(
      (item) =>
        item.settings.mode === settings.mode &&
        (settings.mode !== 'history' || (!singleAnswer && item.id === last))
    )
  return (
    <div role="group" aria-label="Replay templates" className="space-y-1.5">
      <div className="flex items-center justify-between">
        <span className="font-medium">Templates</span>
        {!exact && (
          <span className="text-ink-600 text-xs">
            {current ? 'Customized' : 'Custom settings'}
          </span>
        )}
      </div>
      <div
        className={
          'grid grid-cols-2 gap-1.5 ' +
          (choices.length === 6 ? 'lg:grid-cols-3' : '')
        }
      >
        {choices.map((item) => {
          const selected = item === current
          const Icon =
            board && item.id === 'story' ? ChartBarIcon : icons[item.id]
          return (
            <button
              key={item.id}
              type="button"
              aria-pressed={selected}
              title={item.summary}
              onClick={() => {
                setLast(item.id)
                choose(item)
              }}
              className={
                'focus-visible:ring-primary-500 flex min-h-[44px] min-w-0 items-center justify-center gap-1.5 rounded-lg border px-1 py-1 text-xs font-medium transition-colors focus-visible:ring-2 motion-reduce:transition-none min-[390px]:text-[13px] md:min-h-[38px] ' +
                (selected
                  ? 'border-primary-500 bg-primary-50 text-primary-700'
                  : 'border-ink-200 text-ink-700 hover:border-ink-300 hover:bg-canvas-50')
              }
            >
              <Icon className="h-4 w-4 shrink-0" aria-hidden />
              {item.name}
            </button>
          )
        })}
      </div>
    </div>
  )
}
