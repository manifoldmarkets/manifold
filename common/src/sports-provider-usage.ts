import type { BDL_REQUESTS_PER_MINUTE } from './bdl/constants'
import type { SportsDataProvider } from './sports-provider'

// How much of a sports data provider's per-minute limit is in use, for the
// top of the BALLDONTLIE tab on /admin/sports. Read from
// sports_provider_request_minutes, which counts every HTTP response by
// minute, league and process role in this environment's database.

/** HTTP responses in a span: all of them, the 429s, and other failures. */
export type ProviderRequestCounts = {
  requests: number
  /** HTTP 429. */
  throttled: number
  /** Any other status outside 2xx. */
  failed: number
}

/** The busiest minute in a span. `at` is its start (ms); null with no requests. */
export type ProviderPeakMinute = { requests: number; at: number | null }

export type ProviderProcessRole = keyof typeof BDL_REQUESTS_PER_MINUTE

export interface SportsProviderUsage {
  provider: SportsDataProvider
  /** When the counts were read (ms). */
  asOf: number
  /** Requests a minute the key allows: the latest x-ratelimit-limit seen, else the known limit. */
  limitPerMinute: number
  /** Whether limitPerMinute came from a response header. */
  limitObserved: boolean
  /**
   * The latest x-ratelimit-remaining, and when its request was sent. The
   * provider counts every user of the key, so this includes another
   * environment sharing it; the counts below are this environment's only.
   */
  remaining: { value: number; at: number } | null
  /** The minute under way, so far. */
  thisMinute: ProviderRequestCounts
  /** The last complete minute. */
  lastMinute: ProviderRequestCounts
  /** The last 60 minutes, oldest first, ending with the minute under way. */
  minutes: (ProviderRequestCounts & { minute: number })[]
  /** The last 14 UTC days, oldest first, ending today. */
  days: (ProviderRequestCounts & { day: string; peak: ProviderPeakMinute })[]
  /** Today, UTC. */
  today: ProviderRequestCounts & { peak: ProviderPeakMinute }
  /** The last 7 UTC days, today included. */
  week: ProviderRequestCounts & { peak: ProviderPeakMinute }
  /** Busiest first over the 7 days. */
  byLeague: {
    league: string
    today: ProviderRequestCounts
    week: ProviderRequestCounts
  }[]
  byRole: {
    role: ProviderProcessRole
    today: ProviderRequestCounts
    week: ProviderRequestCounts
  }[]
}
