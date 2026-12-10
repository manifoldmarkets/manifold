// "AI's to-do list" on the AI page (/ai): things people expect AI to do, each
// with the odds its own market gives it. Done ones are ticked, the rest run
// from the most likely to the long shots, and a slider winds the whole list
// back to what traders thought in any month since January 2023.
//
// Everything here is pure, so it is tested without a database: the API
// (backend/api/src/get-ai-hub-board.ts) reads the markets and their past
// prices, these functions decide what each one shows, and the page
// (web/components/ai-hub/ai-board.tsx) draws it.
import { countBy, orderBy } from 'lodash'
import { AI_SERIES_CREATOR_IDS, formatAiOdds } from './ai-hub'
import { isMultiCpmmMechanism } from './contract'
import { ENV } from './envs/constants'

export type AiBoardTheme =
  | 'science'
  | 'medicine'
  | 'robots'
  | 'culture'
  | 'thinking'
  | 'work'

// In the order the page offers them.
export const AI_BOARD_THEMES: { key: AiBoardTheme; label: string }[] = [
  { key: 'science', label: 'Science' },
  { key: 'medicine', label: 'Medicine' },
  { key: 'robots', label: 'Robots' },
  { key: 'culture', label: 'Culture' },
  { key: 'thinking', label: 'Thinking' },
  { key: 'work', label: 'Work' },
]

export type AiBoardItemConfig = {
  // Names the item in analytics, so one is never reused for something else.
  key: string
  // What AI would do, verb first, as it reads under "AI's to-do list".
  label: string
  // The market's deadline in a few words: "by 2030".
  when: string
  theme: AiBoardTheme
  marketId: string
  // For an item priced by one answer of a set market: that answer's text.
  answer?: string
}

// ---------------------------------------------------------------------------
// The list
//
// Each item is one yes/no market that was already on the site, picked by hand
// and read for its rules: it has a deadline, a clear test, and enough traders
// for its price to mean something. The label is ours and the market's own
// question is one tap away. A few markets pay out if the thing happens at
// all, whoever or whatever does it (curing HIV, a day-long fusion reaction);
// the page says so.
// ---------------------------------------------------------------------------

const PROD_AI_BOARD_ITEMS: AiBoardItemConfig[] = [
  // Science
  {
    key: 'imo-gold',
    label: 'Win gold at the Math Olympiad',
    when: 'by 2025',
    theme: 'science',
    marketId: 'BcJbQTDX1rdmaLYGKUOz',
  },
  {
    key: 'imo-perfect',
    label: 'Get a perfect score at the Math Olympiad',
    when: 'in 2026',
    theme: 'science',
    marketId: 'OAL8q0Azzl',
  },
  {
    key: 'math-paper',
    label: 'Write a math paper fit for a top journal',
    when: 'by March 2030',
    theme: 'science',
    marketId: '2tEzuphRlP',
  },
  {
    key: 'frontiermath-85',
    label: 'Score 85% on the FrontierMath test',
    when: 'before 2028',
    theme: 'science',
    marketId: 'dI5U6ps6IP',
  },
  {
    key: 'millennium-one',
    label: 'Solve a Millennium Prize problem',
    when: 'before 2030',
    theme: 'science',
    marketId: '6vw71lj8bi',
  },
  {
    key: 'formal-proofs',
    label: 'Turn any published proof into one a computer can check',
    when: 'in 2029',
    theme: 'science',
    marketId: 'HJdflF0LTJwPNKQmaf6G',
  },
  {
    key: 'math-research',
    label: 'Beat people in every field of math research',
    when: 'by 2028',
    theme: 'science',
    marketId: 'zPcP6626Oy',
  },
  {
    key: 'millennium-all',
    label: 'Solve every Millennium Prize problem',
    when: 'before 2030',
    theme: 'science',
    marketId: 'OI65QnIIys',
  },
  {
    key: 'p-vs-np',
    label: 'Settle P vs NP',
    when: 'by Nov 2027',
    theme: 'science',
    marketId: 'glLUlst5IU',
  },
  {
    key: 'talk-with-animals',
    label: 'Let people talk with animals',
    when: 'before 2035',
    theme: 'science',
    marketId: 'jGqyqZH0eJw1U0dHvxrK',
  },
  {
    key: 'nobel',
    label: 'Win a Nobel Prize',
    when: 'before 2050',
    theme: 'science',
    marketId: 'JUvepd2I1LgLiCozZLZU',
  },
  {
    key: 'fusion-day',
    label: 'Keep a fusion reaction going for a day',
    when: 'by 2030',
    theme: 'science',
    marketId: 'MWUDXNroXZcJFog8krls',
  },
  {
    key: 'solve-chess',
    label: 'Solve chess',
    when: 'by 2040',
    theme: 'science',
    marketId: '66cWxhCKvNUZT0u3qx5V',
  },
  {
    key: 'riemann',
    label: 'Settle the Riemann Hypothesis',
    when: 'before 2035',
    theme: 'science',
    marketId: 'hWHCPxJ8a0yO2LjIioAh',
  },
  {
    key: 'weather-six-months',
    label: 'Forecast local weather six months ahead',
    when: 'before 2030',
    theme: 'science',
    marketId: 'lH0p4zCoTpmWE2F42ULf',
  },

  // Medicine
  {
    key: 'alphafold-nobel',
    label: "Win a Nobel Prize for AlphaFold's makers",
    when: 'before 2030',
    theme: 'medicine',
    marketId: 'ZPAnV0cFwgevbNt7eeIo',
  },
  {
    key: 'drug-first-trial',
    label: 'Design a drug that passes its first human trial',
    when: 'by 2025',
    theme: 'medicine',
    marketId: 'cy4il0tvgl',
  },
  {
    key: 'diagnose',
    label: 'Diagnose patients better than the average doctor',
    when: 'before 2030',
    theme: 'medicine',
    marketId: 'rCdNO5zCP0HAcoLkIO3M',
  },
  {
    key: 'hiv-curable',
    label: 'Make HIV curable',
    when: 'by 2030',
    theme: 'medicine',
    marketId: 'VBXywCjqgQ1ZgwJ45XSi',
  },
  {
    key: 'surgery',
    label: 'Perform surgery with no human help',
    when: 'before 2030',
    theme: 'medicine',
    marketId: 'sfJ1Y7Zuz7YShJYnVLXR',
  },
  {
    key: 'primary-care',
    label: 'Get approved as a primary care doctor',
    when: 'before 2030',
    theme: 'medicine',
    marketId: '2OQCJAOKSq1Kc0h7Oqmo',
  },
  {
    key: 'cure-illness',
    label: 'Cure a major illness that had no cure',
    when: 'before 2030',
    theme: 'medicine',
    marketId: '7XJogo89DyViRUQKaBFn',
  },

  // Robots
  {
    key: 'robotaxi-10-cities',
    label: 'Run driverless taxis in 10 cities',
    when: 'by 2025',
    theme: 'robots',
    marketId: 'tlOBpptrUOJI6Jkjr2Y6',
  },
  {
    key: 'coffee',
    label: "Make coffee in a stranger's kitchen",
    when: 'before 2040',
    theme: 'robots',
    marketId: 'mzkoCF4ggaz3gWqCXAAy',
  },
  {
    key: 'dishwasher',
    label: 'Load the dishwasher',
    when: 'by Sept 2028',
    theme: 'robots',
    marketId: 'Qso3bGCauPj077NTTtkO',
  },
  {
    key: 'housework',
    label: 'Do the housework reliably',
    when: 'before 2030',
    theme: 'robots',
    marketId: 'Q64BBTJSHWQfhovq5bnA',
  },
  {
    key: 'plumber',
    label: 'Replace a plumber',
    when: 'before 2040',
    theme: 'robots',
    marketId: 'j0LwvD984ucIE918jKW2',
  },
  {
    key: 'laundry',
    label: 'Fold laundry as fast as a shop worker',
    when: 'by 2030',
    theme: 'robots',
    marketId: 'uueDZTL9AfiRaFY1Y4QS',
  },
  {
    key: 'ikea',
    label: 'Build IKEA furniture from the instructions',
    when: 'before 2030',
    theme: 'robots',
    marketId: 'SZq208PddR',
  },
  {
    key: 'million-humanoids',
    label: 'Build a million humanoid robots',
    when: 'before 2030',
    theme: 'robots',
    marketId: '2NoKncZsk8U5CaQFWRX8',
  },
  {
    key: 'soccer',
    label: 'Beat the World Cup champions at soccer',
    when: 'by 2038',
    theme: 'robots',
    marketId: 'BcL3ZwucZVssz0HvatLW',
  },
  {
    key: 'pilotless-flight',
    label: 'Fly passengers with no pilot',
    when: 'before 2030',
    theme: 'robots',
    marketId: 'wTnNfSRkPmKWmYSs1uND',
  },
  {
    key: 'cook',
    label: 'Work as a cook in any kitchen',
    when: 'in 2029',
    theme: 'robots',
    marketId: 'Red8L367S1DreBesRRu3',
  },
  {
    key: 'half-physical-work',
    label: 'Take over half of all physical work',
    when: 'before 2030',
    theme: 'robots',
    marketId: '4S1s9hug8VRQWFdwXwgy',
  },
  {
    key: 'marathon',
    label: 'Break the marathon world record',
    when: 'before 2027',
    theme: 'robots',
    marketId: 'sC2ZzZcd6U',
  },

  // Culture
  {
    key: 'audiobooks',
    label: 'Narrate audiobooks without a human',
    when: 'before 2026',
    theme: 'culture',
    marketId: '28RJ23fKDFMr4Mo8YQ4f',
  },
  {
    key: 'philosophy',
    label: 'Write philosophy worth an encyclopedia entry',
    when: 'by 2026',
    theme: 'culture',
    marketId: '2icigEyy4Q5kKDEk5NNK',
  },
  {
    key: 'novel-published',
    label: 'Get a novel published by a Big Five publisher',
    when: 'by 2028',
    theme: 'culture',
    marketId: 'GSp7JeRkf92Ri42dYcgf',
  },
  {
    key: 'hot-100',
    label: 'Put a song in the Billboard Hot 100',
    when: 'by 2030',
    theme: 'culture',
    marketId: 'Ihfmu3T2MXprvmVfz41n',
  },
  {
    key: 'rough-movie',
    label: 'Make a rough full-length movie from a prompt',
    when: 'in 2028',
    theme: 'culture',
    marketId: 'ijfFvS9a12mU7Ahqq3JI',
  },
  {
    key: 'deepfakes',
    label: 'Make instant deepfakes of anyone',
    when: 'by 2027',
    theme: 'culture',
    marketId: 'cNmTnf0Q0OqH2clJS26c',
  },
  {
    key: 'animated-movie',
    label: 'Make a full animated movie from one prompt',
    when: 'by 2028',
    theme: 'culture',
    marketId: 'no8mp0mrRHUqirWh4oUT',
  },
  {
    key: 'anime-series',
    label: 'Make a whole anime series',
    when: 'by 2027',
    theme: 'culture',
    marketId: '38E7Frq0ufEywMThrDBF',
  },
  {
    key: 'good-novel',
    label: 'Write a good novel from a prompt',
    when: 'in 2028',
    theme: 'culture',
    marketId: '7KWVsdps3r3d75KlqMru',
  },
  {
    key: 'good-movie',
    label: 'Make a good full-length movie from a prompt',
    when: 'in early 2028',
    theme: 'culture',
    marketId: 'A319ydGB1B7f4PMOROL3',
  },
  {
    key: 'poetry',
    label: 'Write poetry as good as the great Romantics',
    when: 'in 2028',
    theme: 'culture',
    marketId: 'zPwjG3k8QstuW2Cil0d8',
  },
  {
    key: 'oscar',
    label: 'Get a movie nominated for an Oscar',
    when: 'before 2030',
    theme: 'culture',
    marketId: 'WToaPBXKffiuF2rzcIe8',
  },
  {
    key: 'essays',
    label: 'Write essays as well as Scott Alexander',
    when: 'before 2026',
    theme: 'culture',
    marketId: 'li62GHFVFP0Dqmd1J4hT',
  },

  // Thinking
  {
    key: 'therapist',
    label: 'Be a therapist or coach to 350,000 Americans',
    when: 'in 2028',
    theme: 'thinking',
    marketId: 'YREnvVjBXi5qQFCQhzSv',
  },
  {
    key: 'read-novel',
    label: 'Read a novel and answer questions about it',
    when: 'by 2029',
    theme: 'thinking',
    marketId: 'j7IOXyBOzFiYHtVFXWP3',
  },
  {
    key: 'romantic-partner',
    label: 'Be a romantic partner to 350,000 Americans',
    when: 'in 2028',
    theme: 'thinking',
    marketId: 'kpG0hv16d75ai3JcKZds',
  },
  {
    key: 'video-games',
    label: 'Play any video game well without practice',
    when: 'in 2028',
    theme: 'thinking',
    marketId: 'barjfHPUpHGNKSfhBhJx',
  },
  {
    key: 'turing-test',
    label: 'Pass a two-hour Turing test',
    when: 'by 2029',
    theme: 'thinking',
    marketId: 'nKyHon3IPOqJYzaWTHJB',
  },
  {
    key: 'chatbot-chess',
    label: 'Beat a chess super-grandmaster with a chatbot',
    when: 'by 2028',
    theme: 'thinking',
    marketId: 'LPxYV8cUXZOwTUe5ufrj',
  },
  {
    key: 'no-hallucinations',
    label: 'Stop making things up',
    when: 'by 2028',
    theme: 'thinking',
    marketId: 'dtUG8FldnqFJA2QF7f5Y',
  },
  {
    key: 'agi-2030',
    label: 'Reach AGI',
    when: 'before 2030',
    theme: 'thinking',
    marketId: 'hh2bXhwKDTioZ7KtGKfC',
  },
  {
    key: 'competitive-programming',
    label: 'Beat the best competitive programmers',
    when: 'before 2024',
    theme: 'thinking',
    marketId: 'EygA0P2reULSDzKiIkXF',
  },
  {
    key: 'speedrun',
    label: 'Beat a speedrun world record',
    when: 'by 2024',
    theme: 'thinking',
    marketId: 'S9xaZi56HNsTeCvrWHWE',
  },

  // Work
  {
    key: 'remote-employee',
    label: 'Work as a drop-in remote employee',
    when: 'by 2027',
    theme: 'work',
    marketId: 'Dd6cIaOO5cHHZ6qjh59M',
  },
  {
    key: 'solo-unicorn',
    label: 'Let one person run a billion-dollar company',
    when: 'by 2030',
    theme: 'work',
    marketId: 'kHcZ20thI1bI5gHwOWp6',
  },
  {
    key: 'economy-trend',
    label: "Visibly bend the US economy's trend line",
    when: 'by 2028',
    theme: 'work',
    marketId: 'zg7xJ5ZkJJ4wJPJDPjWO',
  },
  {
    key: 'legal-personhood',
    label: 'Be granted legal personhood',
    when: 'by 2030',
    theme: 'work',
    marketId: 'yU2CNcWsLYWXW0J89qWv',
  },
  {
    key: 'truck-drivers',
    label: 'Halve the number of US truck drivers',
    when: 'before 2029',
    theme: 'work',
    marketId: 'IKsDj5UwcHCkwrWmTE5Q',
  },
]

// ---------------------------------------------------------------------------
// The sets
//
// Things the list should have and no market asked. Each set is one market of
// yes/no answers, one per thing, all with the same deadline, so an item of the
// list is one answer and a bet on the item is a bet on that answer. The ids
// are fixed here before the markets exist, as the series' ids are in
// ai-hub.ts, and backend/scripts/ai-series creates them. Until a set is open
// its items are left off the list.
// ---------------------------------------------------------------------------

export type AiBoardSetKey = 'medicine' | 'science' | 'life'

export const AI_BOARD_SET_IDS: Record<AiBoardSetKey, string> = {
  medicine: '3sfg8FVm2X',
  science: 'ncrhmnNKTb',
  life: 'gGFRZn7vt7',
}

// Every answer of every set resolves on the same day.
export const AI_BOARD_SET_YEAR = 2030
export const AI_BOARD_SET_WHEN = `by the end of ${AI_BOARD_SET_YEAR}`

export type AiBoardSetItem = {
  set: AiBoardSetKey
  key: string
  label: string
  theme: AiBoardTheme
  // The answer's text on the market, to the letter.
  answer: string
}

// The answers are worded as plain statements, since the market asks "which of
// these will happen". Each one's test is in the market's description, written
// in backend/scripts/ai-series/board-sets.ts.
export const AI_BOARD_SET_ITEMS: AiBoardSetItem[] = [
  // Medicine
  {
    set: 'medicine',
    key: 'personal-cancer-vaccine',
    label: 'Treat cancer with an approved personal vaccine',
    theme: 'medicine',
    answer: 'A personalized mRNA cancer vaccine is approved in the US',
  },
  {
    set: 'medicine',
    key: 'lung-cancer-vaccine',
    label: 'Treat lung cancer with an approved vaccine',
    theme: 'medicine',
    answer: 'A vaccine for lung cancer is approved in the US',
  },
  {
    set: 'medicine',
    key: 'diabetes-cells',
    label: 'Treat type 1 diabetes with approved lab-grown cells',
    theme: 'medicine',
    answer:
      'A lab-grown cell therapy for type 1 diabetes is approved in the US',
  },
  {
    set: 'medicine',
    key: 'alzheimers-early',
    label: "Head off Alzheimer's with an approved drug",
    theme: 'medicine',
    answer:
      "An Alzheimer's drug is approved in the US for people with no symptoms",
  },
  {
    set: 'medicine',
    key: 'dog-longevity',
    label: "Extend dogs' lives with an approved drug",
    theme: 'medicine',
    answer: "A drug to extend dogs' lives is approved in the US",
  },
  {
    set: 'medicine',
    key: 'ai-drug-approved',
    label: 'Design a drug that wins approval',
    theme: 'medicine',
    answer: 'A drug designed by AI is approved in the US',
  },
  {
    set: 'medicine',
    key: 'pig-organs',
    label: 'Transplant pig organs with full approval',
    theme: 'medicine',
    answer: 'A gene-edited pig organ is approved for transplant in the US',
  },
  {
    set: 'medicine',
    key: 'regrow-teeth',
    label: 'Regrow teeth with an approved drug',
    theme: 'medicine',
    answer: 'A drug that regrows teeth is approved in any country',
  },

  // Science
  {
    set: 'science',
    key: 'animal-conversation',
    label: 'Win the grand prize for talking with animals',
    theme: 'science',
    answer: 'The Coller Dolittle grand prize for talking with animals is won',
  },
  {
    set: 'science',
    key: 'herculaneum-scrolls',
    label: 'Read ten of the scrolls buried by Vesuvius',
    theme: 'science',
    answer:
      'Ten Herculaneum scrolls have been read in full without opening them',
  },
  {
    set: 'science',
    key: 'fusion-grid',
    label: 'Put fusion power on the grid',
    theme: 'science',
    answer: 'A fusion power plant puts electricity on the grid',
  },
  {
    set: 'science',
    key: 'room-temp-superconductor',
    label: 'Find a room-temperature superconductor',
    theme: 'science',
    answer: 'A room-temperature superconductor at normal pressure is confirmed',
  },
  {
    set: 'science',
    key: 'ai-genome-cell',
    label: 'Write the genome of a living cell',
    theme: 'science',
    answer: 'A living cell runs on a genome written by AI',
  },
  {
    set: 'science',
    key: 'mouse-connectome',
    label: 'Map a whole mouse brain, synapse by synapse',
    theme: 'science',
    answer: 'A synapse-level map of a whole mouse brain is published',
  },

  // Life
  {
    set: 'life',
    key: 'number-one-song',
    label: 'Take a song to No. 1 on the Billboard Hot 100',
    theme: 'culture',
    answer: 'An AI-generated song reaches No. 1 on the Billboard Hot 100',
  },
  {
    set: 'life',
    key: 'hundred-million-film',
    label: 'Make a movie that takes $100 million in cinemas',
    theme: 'culture',
    answer: 'A mostly AI-generated film takes $100 million in cinemas',
  },
  {
    set: 'life',
    key: 'robotaxi-50-metros',
    label: 'Run driverless taxis in 50 US metro areas',
    theme: 'robots',
    answer: 'One company runs driverless taxis in 50 US metro areas',
  },
  {
    set: 'life',
    key: 'table-tennis',
    label: "Beat the world's best table tennis player",
    theme: 'robots',
    answer: 'A robot beats the world No. 1 at table tennis',
  },
  {
    set: 'life',
    key: 'ai-ceo',
    label: 'Be named CEO of an S&P 500 company',
    theme: 'work',
    answer: 'An S&P 500 company names an AI as its CEO',
  },
  {
    set: 'life',
    key: 'ai-inventor',
    label: 'Be named the inventor on a US patent',
    theme: 'work',
    answer: 'A US patent names an AI as an inventor',
  },
]

const setItemConfigs = (): AiBoardItemConfig[] =>
  AI_BOARD_SET_ITEMS.map((item) => ({
    key: item.key,
    label: item.label,
    when: AI_BOARD_SET_WHEN,
    theme: item.theme,
    marketId: AI_BOARD_SET_IDS[item.set],
    answer: item.answer,
  }))

// The picked markets exist on the live site only. The sets can be opened
// anywhere, so they are read everywhere.
export const aiBoardItems = (env: 'PROD' | 'DEV'): AiBoardItemConfig[] => [
  ...(env === 'DEV' ? [] : PROD_AI_BOARD_ITEMS),
  ...setItemConfigs(),
]
export const AI_BOARD_ITEMS = aiBoardItems(ENV)

// ---------------------------------------------------------------------------
// Reading a market as an item
// ---------------------------------------------------------------------------

// A price from a handful of traders is not a forecast, so the item says "no
// odds yet" until its market has this many, and an answer of a set until it
// has its own few as well.
export const AI_BOARD_MIN_TRADERS = 15
export const AI_BOARD_MIN_ANSWER_TRADERS = 5

// Whether a price comes from enough traders to be shown, today or in the
// past. `answerTraders` is given for one answer of a set.
export const aiBoardEnoughTraders = (traders: number, answerTraders?: number) =>
  traders >= AI_BOARD_MIN_TRADERS &&
  (answerTraders === undefined || answerTraders >= AI_BOARD_MIN_ANSWER_TRADERS)

export type AiBoardStatus = 'done' | 'missed' | 'open' | 'waiting'

export type AiHubBoardItem = {
  key: string
  label: string
  when: string
  theme: AiBoardTheme
  contractId: string
  // Set for an item priced by one answer of a set market, with the answer's
  // own words.
  answerId?: string
  answerText?: string
  question: string
  slug: string
  creatorUsername: string
  traders: number
  createdTime: number
  closeTime?: number
  // done: resolved YES. missed: resolved NO. open: trading, with odds.
  // waiting: trading, with too few traders to show odds.
  status: AiBoardStatus
  // Open items only.
  prob?: number
  // Done and missed items only.
  resolvedTime?: number
  // The odds at each of the board's times, two characters a month: see
  // aiBoardHistory. There are none before the market opened, or from the day
  // it resolved.
  history?: string
}

export type AiHubBoard = {
  // The start of each month the slider can show, oldest first. Empty while
  // the past prices are not loaded: the list still shows today's.
  times: number[]
  items: AiHubBoardItem[]
}

// The parts of a market an item is read from.
export type AiBoardAnswer = {
  id: string
  text: string
  // When the answer was added. A set's creator can add one long after the
  // market opened, and before then the thing had not been asked.
  createdTime?: number
  prob?: number
  traders: number
  resolution?: string
  resolutionTime?: number
}

export type AiBoardMarket = {
  id: string
  slug: string
  question: string
  creatorId: string
  creatorUsername: string
  createdTime: number
  closeTime?: number
  visibility: string
  deleted: boolean
  token: string
  outcomeType: string
  mechanism: string
  traders: number
  prob?: number
  resolution?: string
  resolutionTime?: number
  shouldAnswersSumToOne?: boolean
  answers?: AiBoardAnswer[]
}

const isProb = (p: number | undefined): p is number =>
  p !== undefined && Number.isFinite(p) && p >= 0 && p <= 1

const isTime = (t: number | undefined): t is number =>
  t !== undefined && Number.isFinite(t) && t > 0

// What the page says about odds beyond the number: the column they fall in,
// and "<1%" or ">99%" at the ends.
const reading = (prob: number) => {
  const odds = formatAiOdds(prob)
  return `${aiBoardBand({ kind: 'open', prob })} ${
    /^[<>]/.test(odds) ? odds : ''
  }`
}

// Odds as a whole number of `steps` parts (thousandths for 1000). Rounding
// must not change what the page says: 69.99% is not "likely" and 0.99% is not
// "1%", so the nearest count that reads the same is taken.
export function aiBoardRound(prob: number, steps: number) {
  const nearest = Math.round(prob * steps)
  const want = reading(prob)
  const same = [nearest, nearest - 1, nearest + 1].find(
    (n) => n >= 0 && n <= steps && reading(n / steps) === want
  )
  return same ?? nearest
}

const SET_IDS = new Set(Object.values(AI_BOARD_SET_IDS))

// Answers are matched by their words, so a stray space or a look-alike
// character must not hide one.
const sameText = (a: string, b: string) =>
  a.normalize('NFKC').trim() === b.normalize('NFKC').trim()

type Reading =
  | { status: 'done' | 'missed'; resolvedTime: number }
  | { status: 'open'; prob: number }
  | { status: 'waiting' }

// YES is done and NO is missed. A market resolved any other way (cancelled,
// or to a percentage) says neither, so its item is dropped.
const read = (
  resolution: string | undefined,
  resolutionTime: number | undefined,
  prob: number | undefined,
  enoughTraders: boolean
): Reading | undefined => {
  if (resolution !== undefined) {
    if (resolution !== 'YES' && resolution !== 'NO') return undefined
    if (!isTime(resolutionTime)) return undefined
    return {
      status: resolution === 'YES' ? 'done' : 'missed',
      resolvedTime: resolutionTime,
    }
  }
  if (!isProb(prob)) return undefined
  // To a hundredth of a percent: the page shows whole percents, and the
  // list is sent with every load of the page.
  return enoughTraders
    ? { status: 'open', prob: aiBoardRound(prob, 1e4) / 1e4 }
    : { status: 'waiting' }
}

// What one item shows today, or undefined if its market can't be shown: not
// there, not public, not the kind of market the item expects, or resolved
// some way other than YES or NO.
export function readAiBoardItem(
  config: AiBoardItemConfig,
  market: AiBoardMarket | undefined,
  creatorIds: string[] = AI_SERIES_CREATOR_IDS
): AiHubBoardItem | undefined {
  if (!market || market.id !== config.marketId) return undefined
  if (market.deleted || market.visibility !== 'public') return undefined
  if (market.token !== 'MANA') return undefined
  if (!isTime(market.createdTime)) return undefined
  const traders = Number.isFinite(market.traders) ? market.traders : 0

  // An item reads one answer exactly when its market is one of the sets.
  const inSet = SET_IDS.has(config.marketId)
  if (inSet !== (config.answer !== undefined)) return undefined

  let reading: Reading | undefined
  let answerOf: { answerId: string; answerText: string } | undefined
  // When the thing was first asked: the market's opening, or for an answer
  // added to a set later, the day it was added.
  let askedTime = market.createdTime

  if (config.answer === undefined) {
    if (market.outcomeType !== 'BINARY' || market.mechanism !== 'cpmm-1')
      return undefined
    reading = read(
      market.resolution,
      market.resolutionTime,
      market.prob,
      aiBoardEnoughTraders(traders)
    )
  } else {
    // The set ids are public, so anyone could open a market under one first.
    // Only one opened by a house account, in the set's own shape, is read.
    if (!creatorIds.includes(market.creatorId)) return undefined
    if (
      market.outcomeType !== 'MULTIPLE_CHOICE' ||
      !isMultiCpmmMechanism(market.mechanism) ||
      market.shouldAnswersSumToOne !== false
    )
      return undefined
    const wanted = config.answer
    const matches = (market.answers ?? []).filter((a) =>
      sameText(a.text, wanted)
    )
    if (matches.length !== 1) return undefined
    const answer = matches[0]
    const answerTraders = Number.isFinite(answer.traders) ? answer.traders : 0
    answerOf = { answerId: answer.id, answerText: answer.text.trim() }
    if (isTime(answer.createdTime))
      askedTime = Math.max(askedTime, answer.createdTime)
    // A set that was cancelled whole says nothing about any of its answers.
    if (market.resolution !== undefined && answer.resolution === undefined)
      return undefined
    reading = read(
      answer.resolution,
      answer.resolutionTime,
      answer.prob,
      aiBoardEnoughTraders(traders, answerTraders)
    )
  }
  if (!reading) return undefined

  return {
    key: config.key,
    label: config.label,
    when: config.when,
    theme: config.theme,
    contractId: market.id,
    ...answerOf,
    question: market.question,
    slug: market.slug,
    creatorUsername: market.creatorUsername,
    traders,
    createdTime: askedTime,
    ...(isTime(market.closeTime) ? { closeTime: market.closeTime } : {}),
    ...reading,
  }
}

// ---------------------------------------------------------------------------
// The past
// ---------------------------------------------------------------------------

export const AI_BOARD_FIRST_YEAR = 2023

// The times the slider stops at: the start of every month, in UTC, from
// January 2023 to the month `now` is in.
export function aiBoardFrameTimes(now: number) {
  const times: number[] = []
  if (!Number.isFinite(now)) return times
  for (let month = 0; ; month++) {
    const t = Date.UTC(AI_BOARD_FIRST_YEAR, month, 1)
    if (t > now) break
    times.push(t)
  }
  return times
}

// The frame that many years before the newest one, if the slider goes back
// that far and the years come to a whole number of months.
export function aiBoardFrameYearsAgo(times: number[], years: number) {
  const frame = times.length - 1 - 12 * years
  return Number.isInteger(frame) && frame >= 0 ? frame : undefined
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
]

// "July 2025", by the UTC calendar, so the server and every browser print the
// same month.
export function aiBoardMonthLabel(ms: number) {
  const date = new Date(ms)
  const month = MONTHS[date.getUTCMonth()]
  return month ? `${month} ${date.getUTCFullYear()}` : ''
}

// An item's odds at each of the board's times. `probs[i]` is the price after
// the last trade at or before `times[i]`, if there was one; a market nobody
// had traded yet stood at the price it opened at.
//
// The list goes out with every load of the page, so the odds are packed: two
// base-36 digits a month, counting thousandths ("00" is 0%, "rs" is 100%),
// and ".." for a month with none. The item has no history at all when its
// market has too few traders for a price to be shown, resolved or not.
const NO_ODDS = '..'
export function aiBoardHistory(
  times: number[],
  item: { createdTime: number; resolvedTime?: number },
  probs: (number | null | undefined)[],
  opening?: number
) {
  return times
    .map((t, i) => {
      if (t < item.createdTime) return NO_ODDS
      if (item.resolvedTime !== undefined && t >= item.resolvedTime)
        return NO_ODDS
      const traded = probs[i] ?? undefined
      const prob = isProb(traded) ? traded : opening
      return isProb(prob)
        ? aiBoardRound(prob, 1000).toString(36).padStart(2, '0')
        : NO_ODDS
    })
    .join('')
}

// The odds a packed history holds for one of the board's times, if any.
export function aiBoardHistoryAt(history: string | undefined, frame: number) {
  if (!history || !Number.isInteger(frame) || frame < 0) return undefined
  const digits = history.slice(2 * frame, 2 * frame + 2)
  if (!/^[0-9a-z]{2}$/.test(digits)) return undefined
  const prob = parseInt(digits, 36) / 1000
  return isProb(prob) ? prob : undefined
}

// What an item shows at one moment.
export type AiBoardView =
  // Its market was not open yet.
  | { kind: 'unasked' }
  // Open, with no odds to show.
  | { kind: 'waiting' }
  | { kind: 'open'; prob: number }
  | { kind: 'done' }
  | { kind: 'missed' }

// `frame` indexes the board's times; leave it out for today.
export function aiBoardViewAt(
  item: AiHubBoardItem,
  times: number[],
  frame?: number
): AiBoardView {
  const today: AiBoardView =
    item.status === 'open'
      ? isProb(item.prob)
        ? { kind: 'open', prob: item.prob }
        : { kind: 'waiting' }
      : { kind: item.status }
  if (frame === undefined) return today

  const t = times[frame]
  if (t === undefined) return today
  if (t < item.createdTime) return { kind: 'unasked' }
  if (item.status === 'waiting') return { kind: 'waiting' }
  if (item.status !== 'open') {
    // Resolved by then: it already shows how it ended.
    if (item.resolvedTime === undefined || t >= item.resolvedTime) return today
  }
  const then = aiBoardHistoryAt(item.history, frame)
  return then === undefined ? { kind: 'waiting' } : { kind: 'open', prob: then }
}

// ---------------------------------------------------------------------------
// Bands
// ---------------------------------------------------------------------------

export type AiBoardBand =
  | 'done'
  | 'likely'
  | 'tossup'
  | 'longshot'
  | 'waiting'
  | 'missed'
  | 'unasked'

// At or above this an item is "likely"; below the other it is a long shot.
export const AI_BOARD_LIKELY = 0.7
export const AI_BOARD_LONG_SHOT = 0.3

export function aiBoardBand(view: AiBoardView): AiBoardBand {
  if (view.kind !== 'open') return view.kind
  if (view.prob >= AI_BOARD_LIKELY) return 'likely'
  if (view.prob < AI_BOARD_LONG_SHOT) return 'longshot'
  return 'tossup'
}

// The order the page lists the bands in.
export const AI_BOARD_BANDS: AiBoardBand[] = [
  'done',
  'likely',
  'tossup',
  'longshot',
  'waiting',
  'missed',
  'unasked',
]

export type AiBoardEntry = { item: AiHubBoardItem; view: AiBoardView }
export type AiBoardColumns = Record<AiBoardBand, AiBoardEntry[]>

// Every item under the band it is in at one moment, each band in the order it
// reads best: the newest first where things are done or missed, the surest
// first where they are likely, and the wildest first among the long shots.
export function aiBoardColumns(
  items: AiHubBoardItem[],
  times: number[],
  frame?: number
): AiBoardColumns {
  const entries = items.map(
    (item): AiBoardEntry => ({ item, view: aiBoardViewAt(item, times, frame) })
  )
  const prob = (e: AiBoardEntry) => (e.view.kind === 'open' ? e.view.prob : 0)
  const order = (band: AiBoardBand): ((e: AiBoardEntry) => number)[] =>
    band === 'done' || band === 'missed'
      ? [(e) => -(e.item.resolvedTime ?? 0)]
      : band === 'longshot'
      ? [prob]
      : band === 'unasked'
      ? [(e) => e.item.createdTime]
      : [(e) => -prob(e)]
  const column = (band: AiBoardBand) =>
    orderBy(
      entries.filter((e) => aiBoardBand(e.view) === band),
      [...order(band), (e) => -e.item.traders, (e) => e.item.key]
    )
  return {
    done: column('done'),
    likely: column('likely'),
    tossup: column('tossup'),
    longshot: column('longshot'),
    waiting: column('waiting'),
    missed: column('missed'),
    unasked: column('unasked'),
  }
}

export type AiBoardCounts = Record<AiBoardBand, number>

// How many items are in each band at one moment.
export function aiBoardCounts(
  items: AiHubBoardItem[],
  times: number[],
  frame?: number
): AiBoardCounts {
  const counts = countBy(items, (item) =>
    aiBoardBand(aiBoardViewAt(item, times, frame))
  )
  return {
    done: counts.done ?? 0,
    likely: counts.likely ?? 0,
    tossup: counts.tossup ?? 0,
    longshot: counts.longshot ?? 0,
    waiting: counts.waiting ?? 0,
    missed: counts.missed ?? 0,
    unasked: counts.unasked ?? 0,
  }
}

// An item's odds over time, for its small chart: one point per month it had
// odds, then today's. Empty for an item that never had any.
export function aiBoardTrail(
  item: AiHubBoardItem,
  times: number[],
  now: number
) {
  const points: { time: number; prob: number }[] = []
  times.forEach((time, frame) => {
    const view = aiBoardViewAt(item, times, frame)
    if (view.kind === 'open') points.push({ time, prob: view.prob })
  })
  const today = aiBoardViewAt(item, times)
  if (today.kind === 'open') points.push({ time: now, prob: today.prob })
  else if (
    (today.kind === 'done' || today.kind === 'missed') &&
    item.resolvedTime !== undefined
  )
    points.push({
      time: item.resolvedTime,
      prob: today.kind === 'done' ? 1 : 0,
    })
  return points
}
