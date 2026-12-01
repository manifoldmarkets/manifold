import { countBy, max, min, sumBy, uniq } from 'lodash'
import { API } from '../api/schema'
import type { AutomationLeague } from './league-automation'
import { MAX_CREATION_GAME_KEYS } from './major-leagues'

/** One game in a Sports Admin preview, or in the receipt of a creation. */
export type BdlCreationRow = {
  league: AutomationLeague
  eventId: string | null
  question: string | null
  status: 'created' | 'dry-run' | 'skipped' | 'error'
  reason: string | null
  /** Scheduled start (ms). */
  startTime?: number
  /** The ante it would open with (preview), or opened with (created). */
  ante?: number
  contractId?: string
}

export type BdlCreationResult = {
  league: AutomationLeague
  created: number
  wouldCreate: number
  skipped: number
  errors: number
  log: BdlCreationRow[]
}

export type BdlCreationRequest = {
  league: AutomationLeague
  dryRun: boolean
  keys?: string[]
}

const requestSchema = API['admin-sports-create-bdl-markets'].props
const valid = (request: BdlCreationRequest) =>
  requestSchema.safeParse(request).success ? request : undefined

/** What the league's next automatic run would create. It works while the league is off. */
export function creationPreviewRequest(league: AutomationLeague) {
  return valid({ league, dryRun: true })
}

/** The league's real run now, as at :11. The API refuses it while the league is off. */
export function createNowRequest(league: AutomationLeague) {
  return valid({ league, dryRun: false })
}

/** Games a preview would create, each listed once. Only these can be ticked. */
export function creatableKeys(result: BdlCreationResult): string[] {
  const rows = result.log.filter(
    (row) => row.league === result.league && row.eventId
  )
  const counts = countBy(rows, (row) => row.eventId)
  return uniq(
    rows
      .filter((row) => row.status === 'dry-run' && counts[row.eventId!] === 1)
      .map((row) => row.eventId!)
  )
}

/** Real creation of just the ticked games, whether or not the league is on. */
export function selectedCreationRequest(
  result: BdlCreationResult,
  ticked: readonly string[]
) {
  const creatable = new Set(creatableKeys(result))
  const keys = uniq(ticked)
  if (
    !keys.length ||
    keys.length > MAX_CREATION_GAME_KEYS ||
    keys.some((key) => !creatable.has(key))
  )
    return undefined
  return valid({ league: result.league, dryRun: false, keys })
}

export type BdlCreationSummary = {
  /** Markets the run would create (preview) or created (receipt). */
  markets: number
  /** Their antes in mana. */
  totalAnte: number
  /** Counted markets without a valid ante; they add nothing to totalAnte. */
  unpriced: number
  firstStart?: number
  lastStart?: number
  skipped: number
  errors: number
}

const finite = (n: number | undefined): n is number =>
  n !== undefined && Number.isFinite(n)

export function summarizeCreation(
  log: readonly BdlCreationRow[]
): BdlCreationSummary {
  const counted = log.filter(
    (row) => row.status === 'dry-run' || row.status === 'created'
  )
  const priced = counted.filter((row) => finite(row.ante) && row.ante >= 0)
  const starts = counted.map((row) => row.startTime).filter(finite)
  return {
    markets: counted.length,
    totalAnte: sumBy(priced, (row) => row.ante ?? 0),
    unpriced: counted.length - priced.length,
    firstStart: min(starts),
    lastStart: max(starts),
    skipped: log.filter((row) => row.status === 'skipped').length,
    errors: log.filter((row) => row.status === 'error').length,
  }
}
