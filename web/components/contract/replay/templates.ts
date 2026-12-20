import type { Crowd } from './crowd'
import type { ReplayMode } from './replay-stories'
import { presets, type Theme } from './themes'

// Templates own the presentation. Keep trader selection, attribution,
// privacy, sound and any authored text independent of template changes.
export type ReplaySettings = {
  mode: ReplayMode
  theme: Theme
  cut: string
  crowd: Crowd
  showFeed: boolean
  linger: boolean
  showEvents: boolean
  tradeFocus: boolean
  profitFocus: boolean
}

const [manifold, press, midnight, courtside] = presets
export const defaultSettings: ReplaySettings = {
  mode: 'history',
  theme: manifold,
  cut: '37',
  crowd: 'all',
  showFeed: true,
  linger: true,
  showEvents: true,
  tradeFocus: false,
  profitFocus: false,
}

const templates = {
  story: defaultSettings,
  quick: {
    ...defaultSettings,
    theme: press,
    cut: '20',
    crowd: 'none',
    showFeed: false,
    linger: false,
    showEvents: false,
  },
  trader: {
    ...defaultSettings,
    mode: 'spotlight',
    theme: midnight,
    profitFocus: true,
  },
  log: {
    ...defaultSettings,
    theme: courtside,
    cut: '60',
    crowd: 'none',
    tradeFocus: true,
  },
  turns: {
    ...defaultSettings,
    mode: 'turns',
    theme: midnight,
    cut: '20',
    crowd: 'none',
    showFeed: false,
  },
  crowd: { ...defaultSettings, mode: 'conviction', showFeed: false },
  match: {
    ...defaultSettings,
    mode: 'match',
    theme: courtside,
    showFeed: false,
  },
} satisfies Record<string, ReplaySettings>

type TemplateId = keyof typeof templates
export type ReplayTemplate = {
  id: TemplateId
  name: string
  summary: string
  settings: ReplaySettings
}
function card(id: TemplateId, name: string, summary: string): ReplayTemplate {
  return { id, name, summary, settings: templates[id] }
}

export function replayTemplates({
  board,
  percent,
  match,
}: {
  board: boolean
  percent: boolean
  match: boolean
}): ReplayTemplate[] {
  const choices = [
    board
      ? card('story', 'Leaderboard', 'Rankings and trades')
      : card(
          'story',
          'Market story',
          percent ? 'Odds, traders and bets' : 'Price, traders and bets'
        ),
    card(
      'quick',
      'Quick recap',
      board ? (match ? 'Odds by team' : 'Odds by answer') : 'Just the chart'
    ),
    card('trader', 'Trader spotlight', 'One trader’s P&L'),
    card('log', 'Bet log', 'Big trades up close'),
  ]
  if (percent)
    choices.push(
      match
        ? card('match', 'Match recap', 'Goals and scoreline')
        : card('turns', 'Turning points', 'Biggest price swings'),
      card('crowd', 'Crowd conviction', 'Holders vs. odds')
    )
  return choices
}

export function matchesTemplate(
  settings: ReplaySettings,
  template: ReplayTemplate,
  singleAnswer = false
) {
  if (singleAnswer && template.settings.mode === 'history') return false
  return (Object.keys(settings) as (keyof ReplaySettings)[]).every(
    (key) => settings[key] === template.settings[key]
  )
}
