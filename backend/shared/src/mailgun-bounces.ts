import { DAY_MS, MINUTE_MS } from 'common/util/time'
import { log } from './utils'

const BOUNCES_URL = 'https://api.mailgun.net/v3/mg.manifold.markets/bounces'
const PAGE_SIZE = 1000
// Far more than we have. It only stops a list that never ends.
const MAX_PAGES = 500

let bounced: { emails: Set<string>; fetchedAt: number } | undefined
let failedAt = 0

/** Addresses Mailgun won't deliver to, because an earlier email to them
 * bounced for good. Mailgun accepts an email to one of them and then drops it.
 *
 * Kept for a day. Empty if Mailgun can't be read, so an email then goes to
 * everyone, as it would without this list.
 */
export const getBouncedEmails = async (): Promise<Set<string>> => {
  const now = Date.now()
  if (bounced && now - bounced.fetchedAt < DAY_MS) return bounced.emails
  if (now - failedAt < 10 * MINUTE_MS) return new Set()

  try {
    const emails = await fetchBouncedEmails()
    bounced = { emails, fetchedAt: now }
    log(`Read ${emails.size} bounced addresses from Mailgun`)
    return emails
  } catch (error) {
    failedAt = now
    log.error('Could not read the bounced addresses from Mailgun', { error })
    return new Set()
  }
}

const fetchBouncedEmails = async () => {
  const headers = {
    Authorization: `Basic ${btoa(`api:${process.env.MAILGUN_KEY}`)}`,
  }
  const emails = new Set<string>()
  let url = `${BOUNCES_URL}?limit=${PAGE_SIZE}`

  for (let page = 0; page < MAX_PAGES; page++) {
    const response = await fetch(url, {
      headers,
      signal: AbortSignal.timeout(MINUTE_MS / 2),
    })
    if (!response.ok) throw new Error(`Mailgun answered ${response.status}`)
    const { items, paging } = (await response.json()) as {
      items: { address: string }[]
      paging?: { next?: string }
    }
    // The last page still links to a next one, which is empty.
    if (items.length === 0) return emails
    for (const { address } of items) emails.add(address.toLowerCase())
    if (!paging?.next) return emails
    // The key goes with every request, so only follow links to the same list.
    if (!paging.next.startsWith(BOUNCES_URL))
      throw new Error('Mailgun linked to an unexpected page')
    url = paging.next
  }
  throw new Error(`Mailgun listed more than ${MAX_PAGES} pages`)
}
