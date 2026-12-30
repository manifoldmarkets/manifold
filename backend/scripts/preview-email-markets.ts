// Shows what the email market filters keep and drop on today's live markets.
// Reads Manifold's public API only: no keys, no database, no email.
//
//   ts-node -r tsconfig-paths/register preview-email-markets.ts
//
// It uses the site's general ranking. Each person's own list is ranked by
// their topics too, so theirs will differ, but it is drawn from this pool.
import { getEmailMarketProblems, pickEmailMarkets } from 'common/email-markets'
import { isSensitiveQuestion } from 'shared/helpers/email-subject-safety'

const API = 'https://api.manifold.markets/v0'
const POOL = 200
const PAGE = 100
const FETCHES = 8

const get = async (path: string) => {
  const res = await fetch(`${API}/${path}`)
  if (!res.ok) throw new Error(`${path}: ${res.status}`)
  return res.json()
}

// The API's shape of a market, back to the one the site uses.
const toContract = (m: any) => ({
  ...m,
  answers: m.answers?.map((a: any) => ({
    ...a,
    poolYes: a.pool?.YES,
    poolNo: a.pool?.NO,
    prob: a.probability,
  })),
})

const main = async () => {
  const markets: any[] = []
  for (let offset = 0; offset < POOL; offset += PAGE)
    markets.push(
      ...(await get(
        `search-markets?sort=score&filter=open&limit=${PAGE}&offset=${offset}`
      ))
    )
  const contracts: any[] = []
  for (let i = 0; i < markets.length; i += FETCHES)
    contracts.push(
      ...(await Promise.all(
        markets
          .slice(i, i + FETCHES)
          .map(async (m) => toContract(await get(`market/${m.id}`)))
      ))
    )

  const counts: Record<string, number> = {}
  let passed = 0
  for (const c of contracts) {
    const problems: string[] = getEmailMarketProblems(c)
    if (isSensitiveQuestion(c.question)) problems.push('sensitive')
    if (problems.length === 0) passed++
    for (const p of problems) counts[p] = (counts[p] ?? 0) + 1
    console.log(`${(problems.join(', ') || 'ok').padEnd(34)} ${c.question}`)
  }
  console.log(`\n${passed} of ${contracts.length} pass every rule.`, counts)

  const show = (title: string, list: any[]) =>
    console.log(`\n${title}\n${list.map((c) => `- ${c.question}`).join('\n')}`)
  show('First six today', contracts.slice(0, 6))
  show(
    'First six with the filters',
    pickEmailMarkets(
      contracts.filter((c) => !isSensitiveQuestion(c.question)),
      6
    )
  )
}

if (require.main === module)
  main().catch((e) => {
    console.error(e)
    process.exit(1)
  })
