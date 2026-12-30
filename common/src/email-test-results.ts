import { CURRENT_EMAIL_VERSION } from './email-campaign'

// Decides an email test, by rules fixed before it starts. Everything is per
// person picked, not per email sent, so a version can't look better because it
// skipped people.

export type EmailVersionResult = {
  version: string
  picked: number
  sent: number
  skipped: number
  failed: number
  /** People who came to a market from the email. */
  visitors: number
  unsubscribed: number
  traded: number
}

export type EmailVersionVerdict = 'better' | 'worse' | 'no clear difference'

// The chance of calling a difference where there is none.
const VISITS_ERROR_RATE = 0.05
// Unsubscribes only have to look worse, so this errs on the side of caution.
const UNSUBSCRIBES_ERROR_RATE = 0.05

/** The chance of a standard normal value above z (Zelen and Severo). */
export const normalTail = (z: number): number => {
  if (z < 0) return 1 - normalTail(-z)
  const t = 1 / (1 + 0.2316419 * z)
  const density = Math.exp((-z * z) / 2) / Math.sqrt(2 * Math.PI)
  return (
    density *
    t *
    (0.31938153 +
      t *
        (-0.356563782 +
          t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))))
  )
}

/** How many standard errors a's rate is above b's. */
export const getRateDifferenceZ = (
  a: { count: number; people: number },
  b: { count: number; people: number }
) => {
  if (a.people === 0 || b.people === 0) return 0
  const pooled = (a.count + b.count) / (a.people + b.people)
  const error = Math.sqrt(pooled * (1 - pooled) * (1 / a.people + 1 / b.people))
  return error > 0 ? (a.count / a.people - b.count / b.people) / error : 0
}

const getVerdict = (
  result: EmailVersionResult,
  current: EmailVersionResult,
  challengers: number
): { verdict: EmailVersionVerdict; reason: string } => {
  const z = (key: 'visitors' | 'unsubscribed') =>
    getRateDifferenceZ(
      { count: result[key], people: result.picked },
      { count: current[key], people: current.picked }
    )
  if (normalTail(z('unsubscribed')) < UNSUBSCRIBES_ERROR_RATE)
    return { verdict: 'worse', reason: 'more people unsubscribed' }
  const visits = z('visitors')
  // Two sided, and shared between the versions compared with the current one.
  if (2 * normalTail(Math.abs(visits)) < VISITS_ERROR_RATE / challengers)
    return visits > 0
      ? { verdict: 'better', reason: 'more people came to Manifold' }
      : { verdict: 'worse', reason: 'fewer people came to Manifold' }
  return {
    verdict: 'no clear difference',
    reason: 'the difference could be chance',
  }
}

/** Call only once the test has run for as long as planned. */
export const judgeEmailTest = (results: EmailVersionResult[]) => {
  const current = results.find((r) => r.version === CURRENT_EMAIL_VERSION)
  if (!current || current.picked === 0) return undefined
  const challengers = results.filter((r) => r !== current && r.picked > 0)
  const verdicts = challengers.map((r) => ({
    version: r.version,
    ...getVerdict(r, current, challengers.length),
  }))
  const rate = (version: string) => {
    const r = results.find((r) => r.version === version)!
    return r.visitors / r.picked
  }
  const [best] = verdicts
    .filter((v) => v.verdict === 'better')
    .sort((a, b) => rate(b.version) - rate(a.version))
  return { winner: best?.version ?? CURRENT_EMAIL_VERSION, verdicts }
}

// Checked before every batch, over 200 times on a Monday, so it takes much
// stronger evidence than the final result does. See the test for how rarely
// this stops a harmless version.
const HARM_Z = 3.5
const HARM_MIN_COUNT = 20

export type EmailVersionHarm = Pick<
  EmailVersionResult,
  'version' | 'picked' | 'failed' | 'unsubscribed'
>

/** Why to stop a running test now, or undefined to let it go on. */
export const findEmailTestHarm = (results: EmailVersionHarm[]) => {
  const current = results.find((r) => r.version === CURRENT_EMAIL_VERSION)
  if (!current) return undefined
  for (const r of results) {
    if (r === current) continue
    for (const key of ['failed', 'unsubscribed'] as const) {
      const z = getRateDifferenceZ(
        { count: r[key], people: r.picked },
        { count: current[key], people: current.picked }
      )
      if (r[key] >= HARM_MIN_COUNT && z >= HARM_Z)
        return `"${r.version}" ${
          key === 'failed' ? 'failed to send to' : 'was unsubscribed from by'
        } ${r[key]} of ${r.picked} people, against ${current[key]} of ${
          current.picked
        } for the current email`
    }
  }
  return undefined
}
