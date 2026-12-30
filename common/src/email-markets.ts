import { Answer } from './answer'
import { getAnswerProbability, getDisplayProbability } from './calculate'
import { Contract, OutcomeType } from './contract'
import { DAY_MS } from './util/time'

// Picks which markets are worth putting in an email. The email's candidates
// come from the site's ranking, which rewards recent trading, so it is full of
// markets that are all but settled, close before the email is opened, or only
// make sense to the person who made them.

// Emails are often opened a day or two after they are sent.
const MIN_TIME_LEFT = 2 * DAY_MS
const MIN_TRADERS = 10
const DECIDED_BELOW = 0.05
const DECIDED_ABOVE = 0.95
const MAX_PER_CREATOR = 2

const EMAIL_OUTCOME_TYPES: OutcomeType[] = [
  'BINARY',
  'MULTIPLE_CHOICE',
  'PSEUDO_NUMERIC',
  'NUMBER',
  'MULTI_NUMERIC',
  'DATE',
]

export type EmailMarketProblem =
  // Not a question someone can take a side on, or not one to promote.
  | 'type'
  | 'unranked'
  | 'decided'
  | 'personal'
  // Fine markets, but weaker than another one would be.
  | 'closes-soon'
  | 'few-traders'

const WEAK_PROBLEMS: EmailMarketProblem[] = ['closes-soon', 'few-traders']

// "Will I…", "my startup", "@someone's net worth". "World War I" is not that.
export const isPersonalQuestion = (question: string) =>
  /(?<!\b(?:War|Type|Phase|Part|Class) )\bI\b(?!\.)/.test(question) ||
  /\b(my|me|mine)\b/.test(question) ||
  /^My\b/.test(question) ||
  /(^|\s)@\w/.test(question)

const isDecided = (contract: Contract) => {
  const certain = (p: number) => p < DECIDED_BELOW || p > DECIDED_ABOVE
  if (contract.outcomeType === 'BINARY')
    return certain(getDisplayProbability(contract))
  if (contract.outcomeType !== 'MULTIPLE_CHOICE') return false
  // With answers that sum to one, a leader above the limit leaves every other
  // answer below it, so this covers both kinds of multiple choice.
  return (contract.answers as Answer[]).every(
    (a) => a.resolution || certain(getAnswerProbability(contract, a.id))
  )
}

export const getEmailMarketProblems = (
  contract: Contract,
  now = Date.now()
): EmailMarketProblem[] => {
  if (!EMAIL_OUTCOME_TYPES.includes(contract.outcomeType)) return ['type']
  const problems: EmailMarketProblem[] = []
  if (contract.isRanked === false) problems.push('unranked')
  if (isDecided(contract)) problems.push('decided')
  if (isPersonalQuestion(contract.question)) problems.push('personal')
  if (contract.closeTime && contract.closeTime < now + MIN_TIME_LEFT)
    problems.push('closes-soon')
  if ((contract.uniqueBettorCount ?? 0) < MIN_TRADERS)
    problems.push('few-traders')
  return problems
}

const FILLER_WORDS = new Set(
  'the and for will what when who which how that this with from any end before after than more least close have has its are does did into over under between above below january february march april may june july august september october november december'.split(
    ' '
  )
)

const significantWords = (question: string) =>
  new Set(
    question
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .split(' ')
      .filter(
        (w) => w.length > 2 && !FILLER_WORDS.has(w) && !/^(19|20)\d\d$/.test(w)
      )
  )

// Two questions about the same thing, such as two thresholds for one price.
export const isSimilarQuestion = (a: string, b: string) => {
  const [wordsA, wordsB] = [significantWords(a), significantWords(b)]
  const shared = [...wordsA].filter((w) => wordsB.has(w)).length
  const smaller = Math.min(wordsA.size, wordsB.size)
  return shared > 0 && shared / smaller >= 0.5
}

// The best `limit` markets for an email, in the order given. Later rounds only
// run when there aren't enough good ones, so an email never goes missing
// because of these rules: first good and varied markets, then repeats of a
// topic or creator, then weak ones, and settled or personal ones last.
export const pickEmailMarkets = <T extends Contract>(
  candidates: T[],
  limit: number,
  now = Date.now()
): T[] => {
  const ranked = candidates.map((contract) => {
    const problems = getEmailMarketProblems(contract, now)
    return {
      contract,
      level:
        problems.length === 0
          ? 0
          : problems.every((p) => WEAK_PROBLEMS.includes(p))
          ? 1
          : 2,
    }
  })
  const picked: T[] = []
  const addFrom = (level: number, varied: boolean) => {
    for (const { contract, level: contractLevel } of ranked) {
      if (picked.length >= limit) return
      if (contractLevel !== level || picked.includes(contract)) continue
      if (
        varied &&
        (picked.some((p) => isSimilarQuestion(p.question, contract.question)) ||
          picked.filter((p) => p.creatorId === contract.creatorId).length >=
            MAX_PER_CREATOR)
      )
        continue
      picked.push(contract)
    }
  }
  addFrom(0, true)
  addFrom(1, true)
  addFrom(0, false)
  addFrom(1, false)
  addFrom(2, true)
  addFrom(2, false)
  return picked
}
