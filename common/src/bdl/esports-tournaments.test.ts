import {
  admitsEsportsTournament,
  DEFAULT_ESPORTS_TOURNAMENTS,
} from './esports-tournaments'
import type { EsportsGame } from '../esports/types'

function allowed(
  game: EsportsGame,
  title: string,
  tier: string | null,
  stage: string | null = null,
  families = DEFAULT_ESPORTS_TOURNAMENTS[game]
) {
  return admitsEsportsTournament(
    {
      game,
      tournament: { id: 41, name: title, tier },
      stage: stage ? { id: 1, name: stage } : null,
      round: null,
    },
    families
  )
}
it.each<[EsportsGame, string, string | null]>([
  ['cs', 'Intel Extreme Masters Rio 2026', 's'],
  ['cs', 'Perfect World Shanghai Major 2024', 's'],
  ['cs', 'BLAST.tv Austin Major 2025 Stage 2', 's'],
  ['cs', 'PGL Masters Bucharest 2026', 's'],
  ['dota', 'The International 2019', 's'],
  ['dota', 'DreamLeague Season 28', 's'],
  ['lol', 'Mid-Season Invitational 2026', null],
  ['lol', 'LCK 2026 Season', null],
  ['lol', 'Worlds 2026', null],
  ['valorant', 'VCT 2026: China Kickoff', null],
  ['valorant', 'VALORANT Masters Santiago 2026', null],
  ['valorant', 'VALORANT Champions 2025', null],
])('admits recorded %s tournament %s', (game, title, tier) =>
  expect(allowed(game, title, tier)).toBe(true)
)
it.each<[EsportsGame, string, string | null, string?]>([
  ['cs', 'IEM Dallas: European Closed Qualifier 2023', 's'],
  ['cs', 'PGL Fall 2026', 'a'],
  ['cs', 'PGL Fall 2026', 's', 'Open Qualifier'],
  ['dota', 'DreamLeague Season 28', null],
  ['dota', 'DreamLeague Season 28', 'a'],
  ['lol', 'LCS 2027 Promotion Tournament', 's'],
  ['lol', 'LCK CL 2026 Season', null],
  ['lol', '2026 LCK AS Academy League Split 2', null],
  ['lol', 'LCK 2026 Road to MSI', null],
  [
    'valorant',
    'VCT 2027: Americas Kickoff: LATAM North - Qualifier Playoffs',
    null,
  ],
  ['valorant', 'VCT 2025: Game Changers EMEA Stage 1', null],
  ['valorant', 'VALORANT Challengers 2025 North America: Stage 2', null],
  ['cs', 'BLASTED Summer 2026', 's'],
])('rejects %s tournament %s', (game, title, tier, ...[stage]) =>
  expect(allowed(game, title, tier, stage)).toBe(false)
)
it('respects clearing a list and adding a literal tournament family', () => {
  expect(allowed('dota', 'DreamLeague Season 28', 's', null, [])).toBe(false)
  expect(
    allowed('cs', 'YaLLa Compass Summer 2026', 's', null, ['YaLLa Compass'])
  ).toBe(true)
  expect(allowed('cs', 'YaLLa Compass Summer 2026', 's', null, ['.*'])).toBe(
    false
  )
})
