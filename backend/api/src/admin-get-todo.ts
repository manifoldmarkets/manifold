import { orderBy, partition, sumBy } from 'lodash'

import { AdminTodo, AdminTodoItem, AdminTodoSeverity } from 'common/admin-todo'
import { contractPath, PerpContract } from 'common/contract'
import {
  basePermaslug,
  isCompositeSlug,
  OPEN_WEIGHT_MODELS,
  UNCLASSIFIED_GRACE_WINDOW_MS,
} from 'common/perps/open-weight-models'
import { getPerpOracleFreshness } from 'common/perps/oracle'
import { getShopItemOrRetired } from 'common/shop/items'
import { DAY_MS, HOUR_MS, MINUTE_MS } from 'common/util/time'
import { throwErrorIfNotAdmin } from 'shared/helpers/auth'
import {
  createSupabaseDirectClient,
  SupabaseDirectClient,
} from 'shared/supabase/init'
import { log } from 'shared/utils'
import { APIHandler } from './helpers/endpoint'
import { getPerpTradingMode } from './helpers/perp-trading-mode'

// The one page an admin should have to open each day.
//
// Everything here answers "is there something a person has to do?", never "how
// are we doing?". Moderation is left out because /admin/reports and
// /admin/spam already work as queues. Feed staleness and exposure headroom are
// left out because they are alerts and metrics, not tasks.
//
// Each source is read on its own: one that fails is named in `failedSources`
// and the others still load. An empty feed only means "nothing to do" when
// `failedSources` is empty too.

type TodoSource = {
  /** Named to the admin when the source can't be read. */
  label: string
  load: (pg: SupabaseDirectClient, now: number) => Promise<AdminTodoItem[]>
}

// Rows listed per item: enough to recognise what is waiting.
const MAX_ENTRIES = 6

// Merch orders are normally approved the same day.
const MERCH_OVERDUE_MS = 2 * DAY_MS
// Someone is owed money and has done everything asked of them.
const PAYOUT_OVERDUE_MS = DAY_MS
// Redemptions older than this are a leftover backlog to reconcile once.
// Calling them overdue every morning would teach people to skip the page.
const CASHOUT_BACKLOG_MS = 60 * DAY_MS

const SEVERITY_ORDER: Record<AdminTodoSeverity, number> = {
  overdue: 0,
  todo: 1,
  waiting: 2,
}

export const adminGetTodo: APIHandler<'admin-get-todo'> = async (_, auth) => {
  throwErrorIfNotAdmin(auth.uid)
  return await loadAdminTodo(createSupabaseDirectClient(), Date.now())
}

export const loadAdminTodo = async (
  pg: SupabaseDirectClient,
  now: number
): Promise<AdminTodo> => {
  const failedSources: string[] = []
  const loaded = await Promise.all(
    SOURCES.map(async ({ label, load }) => {
      try {
        return await load(pg, now)
      } catch (error) {
        log.error(`[admin-todo] could not read ${label}`, { error })
        failedSources.push(label)
        return []
      }
    })
  )
  const items = orderBy(loaded.flat(), (i) => SEVERITY_ORDER[i.severity])
  return {
    items,
    openCount: items.filter((i) => i.severity !== 'waiting').length,
    failedSources: failedSources.sort(),
    generatedAt: now,
  }
}

const loadMerch: TodoSource['load'] = async (pg, now) => {
  // The same item filter as /admin/merch, so discontinued products still show.
  // Merch orders are created PENDING_FULFILLMENT; the other two statuses are
  // not expected here, and should surface rather than vanish if they appear.
  const orders = await pg.manyOrNone<{
    item_id: string
    status: string
    created_time: string
    printful_order_id: string | null
    metadata: { size?: string; color?: string } | null
    username: string
  }>(
    `select o.item_id, o.status, o.created_time, o.printful_order_id,
            o.metadata, u.username
     from shop_orders o
     join users u on u.id = o.user_id
     where o.item_id like 'merch-%'
       and o.status in ('CREATED', 'PENDING_FULFILLMENT', 'COMPLETED')
     order by o.created_time`
  )
  if (!orders.length) return []

  const oldest = msSince(orders[0].created_time, now)
  const unlinked = orders.filter((o) => !o.printful_order_id).length
  return [
    {
      id: 'merch-unshipped',
      category: 'merch',
      severity: oldest > MERCH_OVERDUE_MS ? 'overdue' : 'todo',
      title: `${plural(orders.length, 'merch order')} not shipped`,
      // Printful tells us when an order ships or is cancelled, but not when a
      // draft is approved, so the feed can't say which step an order is at.
      detail:
        `Oldest is ${formatAge(oldest)} old. Orders reach Printful as drafts ` +
        `that someone has to approve there. We aren't told when that ` +
        `happens, so check Printful: these may be approved and in production.` +
        (unlinked
          ? ` ${plural(unlinked, 'order')} without a Printful id: match by ` +
            `hand using the Manifold reference.`
          : ''),
      actionLabel: 'Open merch admin',
      actionHref: '/admin/merch',
      count: orders.length,
      entries: orders.slice(0, MAX_ENTRIES).map((o) => {
        const name = getShopItemOrRetired(o.item_id)?.name ?? o.item_id
        const variant = [o.metadata?.color, o.metadata?.size]
          .filter(Boolean)
          .join(' / ')
        return {
          label: `@${o.username}: ${name}${variant ? ` (${variant})` : ''}`,
          sublabel: [
            `${formatAge(msSince(o.created_time, now))} old`,
            ...(o.status === 'PENDING_FULFILLMENT' ? [] : [o.status]),
            ...(o.printful_order_id ? [] : ['no Printful id']),
          ].join(' · '),
          href: `/${o.username}`,
        }
      }),
    },
  ]
}

const loadPrizePayouts: TodoSource['load'] = async (pg, now) => {
  const claims = await pg.manyOrNone<{
    sweepstakes_num: number
    rank: number
    prize_amount_usdc: string
    created_time: string
    username: string
  }>(
    `select c.sweepstakes_num, c.rank, c.prize_amount_usdc, c.created_time,
            u.username
     from sweepstakes_prize_claims c
     join users u on u.id = c.user_id
     where c.payment_status = 'awaiting' and c.wallet_address is not null
     order by c.created_time`
  )
  if (!claims.length) return []

  const oldest = msSince(claims[0].created_time, now)
  const total = sumBy(claims, (c) => Number(c.prize_amount_usdc))
  return [
    {
      id: 'prize-payouts-awaiting',
      category: 'prizes',
      severity: oldest > PAYOUT_OVERDUE_MS ? 'overdue' : 'todo',
      title: `${formatUsd(total)} owed to ${plural(
        claims.length,
        'prize winner'
      )}`,
      detail: `Wallets submitted, payment not sent. The longest wait is ${formatAge(
        oldest
      )}.`,
      actionLabel: 'Open prize payouts',
      actionHref: '/admin/prize',
      count: claims.length,
      entries: claims.slice(0, MAX_ENTRIES).map((c) => ({
        label: `@${c.username}: ${formatUsd(Number(c.prize_amount_usdc))}`,
        sublabel: `Drawing #${c.sweepstakes_num} · rank ${
          c.rank
        } · waiting ${formatAge(msSince(c.created_time, now))}`,
        href: `/${c.username}`,
      })),
    },
  ]
}

const loadWinnersWithoutWallet: TodoSource['load'] = async (pg) => {
  const winners = await pg.manyOrNone<{
    sweepstakes_num: number
    rank: number
    username: string
  }>(
    `select s.sweepstakes_num, w.ord::int as rank, u.username
     from sweepstakes s
     cross join lateral unnest(s.winning_ticket_ids)
       with ordinality as w(ticket_id, ord)
     join sweepstakes_tickets t on t.id = w.ticket_id
     join users u on u.id = t.user_id
     left join sweepstakes_prize_claims c
       on c.sweepstakes_num = s.sweepstakes_num and c.user_id = t.user_id
     where s.close_time > now() - interval '90 days'
       and c.wallet_address is null
       and (c.payment_status is null or c.payment_status = 'awaiting')
     order by s.sweepstakes_num desc, w.ord`
  )
  if (!winners.length) return []

  return [
    {
      id: 'prize-winners-no-wallet',
      category: 'prizes',
      severity: 'waiting',
      title: `${plural(winners.length, 'prize winner')} yet to send a wallet`,
      detail:
        'Blocked on the winner, not on us. From drawings that closed in the ' +
        'last 90 days.',
      actionLabel: 'Open prize payouts',
      actionHref: '/admin/prize',
      count: winners.length,
      entries: winners.slice(0, MAX_ENTRIES).map((w) => ({
        label: `@${w.username}`,
        sublabel: `Drawing #${w.sweepstakes_num} · rank ${w.rank}`,
        href: `/${w.username}`,
      })),
    },
  ]
}

const loadPrizeDrawings: TodoSource['load'] = async (pg, now) => {
  // Undrawn drawings: closed ones need winners, open ones an announcement.
  const drawings = await pg.manyOrNone<{
    name: string
    close_time: string
    announcement_sent: boolean
  }>(
    `select name, close_time, announcement_sent
     from sweepstakes
     where winning_ticket_ids is null
     order by close_time`
  )
  const [closed, open] = partition(
    drawings,
    (d) => msSince(d.close_time, now) >= 0
  )
  const unannounced = open.filter((d) => !d.announcement_sent)

  const items: AdminTodoItem[] = []
  if (closed.length)
    items.push({
      id: 'prize-drawings-undrawn',
      category: 'prizes',
      severity: 'overdue',
      title: `${plural(closed.length, 'prize drawing')} closed without winners`,
      detail: 'Nobody can claim until winners are selected.',
      actionLabel: 'Open prize drawings',
      actionHref: '/prize',
      count: closed.length,
      entries: closed.slice(0, MAX_ENTRIES).map((d) => ({
        label: d.name,
        sublabel: `Closed ${formatAge(msSince(d.close_time, now))} ago`,
      })),
    })
  if (unannounced.length)
    items.push({
      id: 'prize-drawings-unannounced',
      category: 'prizes',
      severity: 'todo',
      title: `${plural(
        unannounced.length,
        'open prize drawing'
      )} not announced`,
      detail: 'Open for entries, but the notification has not been sent.',
      actionLabel: 'Open prize drawings',
      actionHref: '/prize',
      count: unannounced.length,
      entries: unannounced.slice(0, MAX_ENTRIES).map((d) => ({
        label: d.name,
        sublabel: `Closes in ${formatAge(-msSince(d.close_time, now))}`,
      })),
    })
  return items
}

const loadCharityGiveaways: TodoSource['load'] = async (pg, now) => {
  const giveaways = await pg.manyOrNone<{
    name: string
    prize_amount_usd: string
    close_time: string
  }>(
    `select name, prize_amount_usd, close_time
     from charity_giveaways
     where winning_ticket_id is null and close_time < now()
     order by close_time`
  )
  if (!giveaways.length) return []

  return [
    {
      id: 'charity-giveaways-undrawn',
      category: 'prizes',
      severity: 'overdue',
      title: `${plural(
        giveaways.length,
        'charity giveaway'
      )} closed without a winner`,
      detail: 'No winning ticket has been drawn.',
      actionLabel: 'Open charity giveaways',
      actionHref: '/charity',
      count: giveaways.length,
      entries: giveaways.slice(0, MAX_ENTRIES).map((g) => ({
        label: `${g.name}: ${formatUsd(Number(g.prize_amount_usd))}`,
        sublabel: `Closed ${formatAge(msSince(g.close_time, now))} ago`,
      })),
    },
  ]
}

const loadCashouts: TodoSource['load'] = async (pg, now) => {
  // The "Needs review" rows of get-cashouts: bank details still held.
  const cashouts = await pg.manyOrNone<{
    username: string
    created_time: string
    payout_in_dollars: string | null
  }>(
    `select u.username, t.created_time,
            (t.data->'data'->>'payoutInDollars')::numeric as payout_in_dollars
     from delete_after_reading d
     join txns t on d.data->>'txnId' = t.id
     join users u on u.id = d.user_id
     where t.category = 'CASH_OUT'
     order by t.created_time`
  )
  const [backlog, current] = partition(
    cashouts,
    (c) => msSince(c.created_time, now) > CASHOUT_BACKLOG_MS
  )

  const toItem = (
    rows: typeof cashouts,
    item: Pick<AdminTodoItem, 'id' | 'severity' | 'title' | 'detail'>
  ): AdminTodoItem => ({
    ...item,
    category: 'payments',
    actionLabel: 'Open redemptions',
    actionHref: '/admin/redemptions',
    count: rows.length,
    entries: rows.slice(0, MAX_ENTRIES).map((c) => ({
      label: `@${c.username}: ${formatUsd(Number(c.payout_in_dollars ?? 0))}`,
      sublabel: `Requested ${formatAge(msSince(c.created_time, now))} ago`,
      href: `/${c.username}`,
    })),
  })
  const totalOf = (rows: typeof cashouts) =>
    formatUsd(sumBy(rows, (c) => Number(c.payout_in_dollars ?? 0)))

  const items: AdminTodoItem[] = []
  if (current.length) {
    const oldest = msSince(current[0].created_time, now)
    items.push(
      toItem(current, {
        id: 'cashouts-to-review',
        severity: oldest > PAYOUT_OVERDUE_MS ? 'overdue' : 'todo',
        title: `${plural(current.length, 'cash redemption')} to review`,
        detail: `${totalOf(
          current
        )} held for approval. The longest wait is ${formatAge(oldest)}.`,
      })
    )
  }
  if (backlog.length)
    items.push(
      toItem(backlog, {
        id: 'cashouts-backlog',
        severity: 'waiting',
        title: `${plural(backlog.length, 'old cash redemption')} to reconcile`,
        detail: `${totalOf(backlog)} held for more than ${formatAge(
          CASHOUT_BACKLOG_MS
        )}. A backlog to clear once, not daily work.`,
      })
    )
  return items
}

const loadPerps: TodoSource['load'] = async (pg, now) => {
  const items: AdminTodoItem[] = []

  const mode = getPerpTradingMode()
  if (mode !== 'enabled')
    items.push({
      id: 'perp-trading-mode',
      category: 'perps',
      severity: 'overdue',
      title: `Perp trading is ${mode}`,
      detail:
        (mode === 'halted'
          ? 'Users can neither open nor close positions.'
          : 'Users can close positions but not open or add to them.') +
        ' Once the incident is over, set PERP_TRADING_MODE=enabled and roll ' +
        'the API instances.',
      actionLabel: 'Open perps',
      actionHref: '/perps',
      count: 1,
      entries: [],
    })

  const contracts = await pg.map(
    `select data from contracts
     where mechanism = 'perp' and resolution_time is null`,
    [],
    (row) => row.data as PerpContract
  )
  // The checks order execution makes, so "stopped" here is what traders see.
  const stopped = contracts.flatMap((contract) => {
    if (contract.solvencyHaltTime != null)
      return [
        {
          contract,
          reason: `Solvency halt for ${formatAge(
            msSince(contract.solvencyHaltTime, now)
          )}: ${contract.solvencyHaltReason ?? 'no reason recorded'}`,
        },
      ]
    const { status, ageMs, reason } = getPerpOracleFreshness(contract, now)
    if (status === 'fresh') return []
    return [
      {
        contract,
        reason: [
          contract.oracleFeedId,
          reason ?? 'Price is older than the market allows',
          ageMs == null ? 'no usable price' : `price ${formatAge(ageMs)} old`,
        ].join(' · '),
      },
    ]
  })
  if (stopped.length)
    items.push({
      id: 'perp-stopped-markets',
      category: 'perps',
      severity: 'overdue',
      title: `${plural(stopped.length, 'perp market')} not trading`,
      detail:
        'Halted for solvency, or without a fresh oracle price. Users can ' +
        'neither open nor close positions.',
      actionLabel: 'Open perps',
      actionHref: '/perps',
      count: stopped.length,
      entries: stopped.slice(0, MAX_ENTRIES).map(({ contract, reason }) => ({
        label: contract.question,
        sublabel: reason,
        href: contractPath(contract),
      })),
    })
  return items
}

const loadModelClassifications: TodoSource['load'] = async (pg, now) => {
  const rows = await pg.manyOrNone<{
    permaslug: string
    first_ranked_at: string
  }>(
    `select permaslug, first_ranked_at
     from model_classifications
     where open is null and first_ranked_at is not null
     order by first_ranked_at`
  )
  // The index ignores both of these, whatever anyone answers.
  const models = rows.filter((r) => {
    const slug = basePermaslug(r.permaslug)
    return !isCompositeSlug(slug) && !OPEN_WEIGHT_MODELS[slug]
  })
  if (!models.length) return []

  const expired = models.filter(
    (m) => msSince(m.first_ranked_at, now) > UNCLASSIFIED_GRACE_WINDOW_MS
  ).length
  const grace = formatAge(UNCLASSIFIED_GRACE_WINDOW_MS)
  return [
    {
      id: 'perp-model-classifications',
      category: 'perps',
      severity: expired ? 'overdue' : 'todo',
      title: `${plural(models.length, 'ranked AI model')} to classify`,
      detail: expired
        ? `The open-weight index has stopped publishing: ${expired} ` +
          `unclassified for more than ${grace}.`
        : `The open-weight index stops publishing ${grace} after a model is ` +
          `first ranked if it is still unclassified.`,
      actionLabel: 'Classify models',
      actionHref: '/admin/model-classifications',
      count: models.length,
      entries: models.slice(0, MAX_ENTRIES).map((m) => ({
        label: m.permaslug,
        sublabel: `Ranked ${formatAge(msSince(m.first_ranked_at, now))} ago`,
      })),
    },
  ]
}

const SOURCES: TodoSource[] = [
  { label: 'merch orders', load: loadMerch },
  { label: 'prize payouts', load: loadPrizePayouts },
  { label: 'prize drawings', load: loadPrizeDrawings },
  { label: 'prize winners without a wallet', load: loadWinnersWithoutWallet },
  { label: 'charity giveaways', load: loadCharityGiveaways },
  { label: 'cash redemptions', load: loadCashouts },
  { label: 'perp markets', load: loadPerps },
  { label: 'AI model classifications', load: loadModelClassifications },
]

const msSince = (time: string | number, now: number) =>
  now - new Date(time).getTime()

const formatAge = (ms: number) => {
  if (ms < HOUR_MS) return `${Math.max(1, Math.round(ms / MINUTE_MS))}m`
  if (ms < DAY_MS) return `${Math.round(ms / HOUR_MS)}h`
  return `${Math.round(ms / DAY_MS)}d`
}

const formatUsd = (amount: number) =>
  `$${amount.toLocaleString('en-US', { maximumFractionDigits: 2 })}`

const plural = (count: number, noun: string) =>
  `${count} ${noun}${count === 1 ? '' : 's'}`
