import { groupBy, mapValues, minBy, uniq } from 'lodash'

// Pages whose funnels /stats breaks out: how many signed-in users reach each
// one, how many get there from its pill on the home page or its link in the
// sidebar, and how many of them trade there.
export const STAT_SURFACES = ['sports', 'midterms', 'perps'] as const
export type StatSurface = (typeof STAT_SURFACES)[number]

// The event property web/lib/service/analytics.ts tags every event fired on a
// surface's pages with. Not `surface`: discovery events already use that name
// for which search surface they came from.
export const STAT_SURFACE_EVENT_KEY = 'funnel'

type StatSurfaceDefinition = {
  label: string
  // Path prefixes of the surface's pages.
  paths: string[]
  // `topic` of the home pill's 'select search topic' event
  // (web/components/search.tsx).
  pillTopic: string
  // Click events of the surface's link in the sidebar, which is also the menu
  // drawer on phones: 'sidebar: ' plus the link's tracking name
  // (web/components/nav/sidebar-item.tsx). Old names stay listed so the days
  // they were live keep their clicks.
  sidebarEvents: string[]
  // When the sidebar has linked to the surface, for reading its charts.
  sidebarNote: string
  // Page-view events the pages logged before events carried the tag, so days
  // from before it existed still count visitors.
  legacyViewEvents: string[]
  legacyViewEventPrefixes: string[]
}

export const STAT_SURFACE_DEFINITIONS: Record<
  StatSurface,
  StatSurfaceDefinition
> = {
  sports: {
    label: 'Sports',
    paths: ['/sports'],
    pillTopic: 'sports',
    sidebarEvents: ['sidebar: Sports'],
    sidebarNote: 'Sports has been in the sidebar since Dec 3, 2026.',
    legacyViewEvents: ['view /sports', 'view world cup dashboard'],
    legacyViewEventPrefixes: ['view /sports/'],
  },
  midterms: {
    label: 'Midterms',
    paths: ['/election'],
    pillTopic: 'midterms-2026',
    sidebarEvents: ['sidebar: Election'],
    sidebarNote: 'The sidebar linked to this page from Oct 13 to Nov 9, 2026.',
    legacyViewEvents: ['view us midterms page 2026'],
    legacyViewEventPrefixes: [],
  },
  perps: {
    label: 'Perps',
    paths: ['/perps'],
    pillTopic: 'perps',
    sidebarEvents: ['sidebar: Perps'],
    sidebarNote:
      'The sidebar linked to this page from Dec 3, 2026; the link has since been removed.',
    legacyViewEvents: ['view perps page'],
    legacyViewEventPrefixes: [],
  },
}

export const isStatSurface = (value: unknown): value is StatSurface =>
  STAT_SURFACES.includes(value as StatSurface)

export const getStatSurface = (pathname: string): StatSurface | undefined =>
  STAT_SURFACES.find((surface) =>
    STAT_SURFACE_DEFINITIONS[surface].paths.some(
      (path) => pathname === path || pathname.startsWith(path + '/')
    )
  )

// Bets become contract interactions rather than user_events rows, so the web
// client logs one of these alongside each trade placed on a surface page.
export const SURFACE_TRADE_EVENT = 'funnel trade'
// The tracked events that count as a trade: bets and limit orders, sells, and
// perp orders (opens, adds and closes). All are counted when submitted, as the
// traded-anywhere lookup counts contract_bets and perp_orders.
export const SURFACE_TRADE_SOURCE_EVENTS = ['bet', 'sell shares', 'perp trade']

export const SURFACE_PILL_EVENT = 'select search topic'
export const SURFACE_SIDEBAR_EVENTS = STAT_SURFACES.flatMap(
  (surface) => STAT_SURFACE_DEFINITIONS[surface].sidebarEvents
)

// Bumped whenever a day's funnels gain a field. The stats job stores it with
// each day and recomputes recent days stored under an older one, so they pick
// the new field up. 2: sidebar clicks.
export const SURFACE_FUNNELS_VERSION = 2
export const SURFACE_FUNNELS_VERSION_KEY = 'version'

export type SurfaceFunnelDay = {
  // Signed-in users who clicked the surface's pill on the home page.
  pillUsers: number
  // Signed-in users who clicked the surface's link in the sidebar. Null for
  // days stored before these were counted.
  sidebarUsers: number | null
  // Signed-in users who opened one of the surface's pages.
  visitors: number
  // Visitors who traded anywhere on the site that day, here or elsewhere.
  tradedAnywhere: number
  // Visitors who traded on one of the surface's pages. The three trade counts
  // are null for days before events were tagged with their page.
  tradedHere: number | null
  trades: number | null
  // Pill clickers who traded on the surface after clicking.
  pillTraded: number | null
  // Sidebar clickers who traded on the surface after clicking. Someone who
  // clicked both the pill and the sidebar link counts under each.
  sidebarTraded: number | null
}

export type SurfaceFunnels = Record<StatSurface, SurfaceFunnelDay>

// One user_events row, as the stats job reads it.
export type SurfaceEventRow = {
  userId: string
  tsMs: number
  name: string
  topic: string | null
  // The STAT_SURFACE_EVENT_KEY tag.
  funnel: string | null
}

type ClassifiedEvent = {
  kind: 'pill' | 'sidebar' | 'view' | 'trade'
  surface: StatSurface
  userId: string
  tsMs: number
}

const legacyViewSurface = (name: string) =>
  STAT_SURFACES.find((surface) => {
    const def = STAT_SURFACE_DEFINITIONS[surface]
    return (
      def.legacyViewEvents.includes(name) ||
      def.legacyViewEventPrefixes.some((prefix) => name.startsWith(prefix))
    )
  })

export const classifySurfaceEvent = (
  row: SurfaceEventRow
): ClassifiedEvent | undefined => {
  const { userId, tsMs, name } = row
  // Pills live on the home page, so the topic says which surface they lead to.
  if (name === SURFACE_PILL_EVENT) {
    const surface = STAT_SURFACES.find(
      (s) => STAT_SURFACE_DEFINITIONS[s].pillTopic === row.topic
    )
    return surface && { kind: 'pill', surface, userId, tsMs }
  }
  // Sidebar links are on every page, so the link's name says where it leads,
  // whichever surface's page it was clicked on.
  const linked = STAT_SURFACES.find((s) =>
    STAT_SURFACE_DEFINITIONS[s].sidebarEvents.includes(name)
  )
  if (linked) return { kind: 'sidebar', surface: linked, userId, tsMs }
  const tagged = isStatSurface(row.funnel) ? row.funnel : undefined
  if (name === SURFACE_TRADE_EVENT)
    return tagged && { kind: 'trade', surface: tagged, userId, tsMs }
  if (!name.startsWith('view ')) return undefined
  const surface = tagged ?? legacyViewSurface(name)
  return surface && { kind: 'view', surface, userId, tsMs }
}

// A click on a pill or a sidebar link is not a visit: the page may never load.
const isVisit = (e: ClassifiedEvent) => e.kind === 'view' || e.kind === 'trade'

// Users the funnels count as visitors of any surface: the ids to look up
// trades for before calling computeSurfaceFunnels.
export const getSurfaceVisitorIds = (rows: SurfaceEventRow[]) =>
  uniq(
    rows
      .map(classifySurfaceEvent)
      .filter((e): e is ClassifiedEvent => !!e && isVisit(e))
      .map((e) => e.userId)
  )

// One day of funnels. `tradedAnywhereIds` holds the visitors who placed any
// trade that day. Trades on the pages are only known once the web client tags
// events, and its tagged page views land whenever anyone visits, so a day with
// no tagged events predates tagging: its trade counts are null, not zero.
export const computeSurfaceFunnels = (
  rows: SurfaceEventRow[],
  tradedAnywhereIds: Set<string>
): SurfaceFunnels => {
  const events = rows
    .map(classifySurfaceEvent)
    .filter((e): e is ClassifiedEvent => !!e)
  const tracked = rows.some((r) => isStatSurface(r.funnel))
  const bySurface = groupBy(events, (e) => e.surface)

  const funnelFor = (surface: StatSurface): SurfaceFunnelDay => {
    const surfaceEvents = bySurface[surface] ?? []
    const trades = surfaceEvents.filter((e) => e.kind === 'trade')
    // A trade on the page is a visit even if its page view never landed.
    const visitorIds = uniq(surfaceEvents.filter(isVisit).map((e) => e.userId))
    const traderIds = new Set(trades.map((e) => e.userId))
    // The users who clicked one way in, and how many of them traded on the
    // surface at or after their first click.
    const entry = (kind: 'pill' | 'sidebar') => {
      const firstClickMs = mapValues(
        groupBy(
          surfaceEvents.filter((e) => e.kind === kind),
          (e) => e.userId
        ),
        (clicks) => minBy(clicks, (e) => e.tsMs)!.tsMs
      )
      const traded = Object.entries(firstClickMs).filter(([userId, ms]) =>
        trades.some((t) => t.userId === userId && t.tsMs >= ms)
      ).length
      return { users: Object.keys(firstClickMs).length, traded }
    }
    const pill = entry('pill')
    const sidebar = entry('sidebar')

    return {
      pillUsers: pill.users,
      sidebarUsers: sidebar.users,
      visitors: visitorIds.length,
      tradedAnywhere: visitorIds.filter((id) => tradedAnywhereIds.has(id))
        .length,
      tradedHere: tracked ? traderIds.size : null,
      trades: tracked ? trades.length : null,
      pillTraded: tracked ? pill.traded : null,
      sidebarTraded: tracked ? sidebar.traded : null,
    }
  }

  return {
    sports: funnelFor('sports'),
    midterms: funnelFor('midterms'),
    perps: funnelFor('perps'),
  }
}

const countOrNull = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : null

// Reads a daily_surface_funnels.funnels value. Each surface is read on its own
// and dropped if missing or malformed, so adding a surface later leaves the
// older rows readable for the rest. A field added later reads as null on the
// days stored before it.
export const parseSurfaceFunnels = (
  json: unknown
): Partial<SurfaceFunnels> | undefined => {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return undefined
  const record = json as Record<string, unknown>
  const parsed: Partial<SurfaceFunnels> = {}
  for (const surface of STAT_SURFACES) {
    const day = record[surface]
    if (!day || typeof day !== 'object' || Array.isArray(day)) continue
    const d = day as Record<string, unknown>
    const pillUsers = countOrNull(d.pillUsers)
    const visitors = countOrNull(d.visitors)
    const tradedAnywhere = countOrNull(d.tradedAnywhere)
    if (pillUsers === null || visitors === null || tradedAnywhere === null)
      continue
    parsed[surface] = {
      pillUsers,
      sidebarUsers: countOrNull(d.sidebarUsers),
      visitors,
      tradedAnywhere,
      tradedHere: countOrNull(d.tradedHere),
      trades: countOrNull(d.trades),
      pillTraded: countOrNull(d.pillTraded),
      sidebarTraded: countOrNull(d.sidebarTraded),
    }
  }
  return parsed
}
