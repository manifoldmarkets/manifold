import type { EsportsGame, EsportsSeriesFacts } from '../esports/types'

export const DEFAULT_ESPORTS_TOURNAMENTS: Record<EsportsGame, string[]> = {
  cs: ['Majors', 'IEM', 'BLAST', 'ESL Pro League', 'PGL', 'Esports World Cup'],
  dota: [
    'The International',
    'DreamLeague',
    'BLAST Slam',
    'ESL One',
    'PGL Wallachia',
    'Esports World Cup',
  ],
  lol: ['Worlds', 'MSI', 'LCK', 'LPL', 'LEC', 'LCS'],
  valorant: [
    'VCT Masters',
    'VCT Champions',
    'VCT Americas',
    'VCT EMEA',
    'VCT Pacific',
    'VCT China',
  ],
}
export const isEsportsLeague = (s: string): s is EsportsGame =>
  Object.prototype.hasOwnProperty.call(DEFAULT_ESPORTS_TOURNAMENTS, s)

const words = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()

function familyName(game: EsportsGame, s: string) {
  const n = words(s)
    .split(' ')
    .filter((w) => !/^20\d{2}$/.test(w))
    .join(' ')
  if (game === 'cs') return n.replace(/^intel extreme masters\b/, 'iem')
  if (game === 'lol')
    return n
      .replace(/^mid season invitational\b/, 'msi')
      .replace(/^(?:league of legends )?world championship\b/, 'worlds')
  if (game === 'valorant')
    return n
      .replace(/^valorant champions tour\b/, 'vct')
      .replace(/^valorant (masters|champions)\b/, 'vct $1')
  return n
}

export function admitsEsportsTournament(
  series: Pick<EsportsSeriesFacts, 'game' | 'tournament' | 'stage' | 'round'>,
  allowed: readonly string[]
) {
  const { game, tournament, stage, round } = series
  if ((game === 'cs' || game === 'dota') && tournament.tier !== 's')
    return false
  const context = words(
    [tournament.name, stage?.name, round].filter(Boolean).join(' ')
  )
  if (
    /\b(?:qualifiers?|qualifying|qualification|relegation|promotion|showmatch|academy)\b/.test(
      context
    )
  )
    return false
  if (game === 'lol' && /\b(?:cl|challengers?|road to msi)\b/.test(context))
    return false
  if (
    game === 'valorant' &&
    /\b(?:challengers?|game changers|ascension)\b/.test(context)
  )
    return false
  const name = familyName(game, tournament.name)
  return allowed.some((item) => {
    const family = familyName(game, item)
    if (game === 'cs' && family === 'majors') return /\bmajor\b/.test(name)
    return !!family && (name === family || name.startsWith(family + ' '))
  })
}
