import { Answer, sortAnswers } from 'common/answer'
import { getAnswerProbability, getDisplayProbability } from 'common/calculate'
import { Contract, MultiContract } from 'common/contract'
import { getContractOGProps } from 'common/contract-seo'
import { escapeHtmlAttribute as escapeHtml } from 'common/util/html'
import { contractUrl } from 'shared/utils'

// The redesigned Monday email, built here rather than from a Mailgun template
// so the repo shows exactly what is sent. It is text first: the odds, what
// moved this week and the questions are all readable with images blocked.

const MIN_MOVE = 0.1
const MAX_MOVES = 3
const MAX_MORE = 3
const LEAD_ANSWERS = 3
const MAX_SUBJECT_LENGTH = 90
export const MIN_TRENDING_MARKETS = 4

const percent = (p: number) =>
  p < 0.01 ? 'under 1%' : p > 0.99 ? 'over 99%' : `${Math.round(p * 100)}%`

type MarketLink = (contract: Contract) => string
type Odds = { label?: string; value: string }
type Move = { label?: string; from: number; to: number }

const topAnswers = (contract: Contract) =>
  contract.outcomeType === 'MULTIPLE_CHOICE'
    ? sortAnswers(contract, contract.answers as Answer[], 'prob-desc').filter(
        (a) => !a.resolution
      )
    : []

const answerOdds = (contract: Contract, answer: Answer): Odds => ({
  label: answer.text,
  value: percent(getAnswerProbability(contract as MultiContract, answer.id)),
})

// What traders think right now, in one line. Undefined when the market has no
// simple number, such as a perp.
const getOdds = (contract: Contract): Odds | undefined => {
  if (contract.outcomeType === 'BINARY')
    return { value: `${percent(getDisplayProbability(contract))} chance` }
  const [leader] = topAnswers(contract)
  if (leader) return answerOdds(contract, leader)
  const { numericValue } = getContractOGProps(contract)
  return numericValue ? { value: `Traders expect ${numericValue}` } : undefined
}

// The biggest change in the past week, if it is worth telling someone about.
const getMove = (contract: Contract): Move | undefined => {
  const moves: Move[] =
    contract.outcomeType === 'BINARY'
      ? [
          {
            to: getDisplayProbability(contract),
            from:
              getDisplayProbability(contract) -
              (contract.probChanges?.week ?? 0),
          },
        ]
      : topAnswers(contract).map((a) => {
          const to = getAnswerProbability(contract as MultiContract, a.id)
          return { label: a.text, to, from: to - (a.probChanges?.week ?? 0) }
        })
  const size = (m: Move) => Math.abs(m.to - m.from)
  const [biggest] = moves
    .filter((m) => size(m) >= MIN_MOVE && m.from >= 0 && m.from <= 1)
    .sort((a, b) => size(b) - size(a))
  return biggest
}

const getDetails = (contract: Contract) => {
  const traders = contract.uniqueBettorCount ?? 0
  const closes =
    contract.closeTime &&
    new Date(contract.closeTime).toLocaleDateString('en-US', {
      timeZone: 'America/Los_Angeles',
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    })
  return [
    traders > 1 && `${traders.toLocaleString('en-US')} traders`,
    closes && `closes ${closes}`,
  ]
    .filter(Boolean)
    .join(' · ')
}

// The question with its odds, if both fit in an inbox line.
const getSubjectWithOdds = (contract: Contract) => {
  const odds = getOdds(contract)
  if (!odds) return undefined
  const answer = odds.label ? `${odds.label}, ${odds.value}` : odds.value
  const subject = `${contract.question} ${answer}`
  return subject.length <= MAX_SUBJECT_LENGTH ? subject : undefined
}

const FONT = 'font-family:Arial,Helvetica,sans-serif;'
const link = (url: string, style: string, text: string) =>
  `<a href="${escapeHtml(
    url
  )}" target="_blank" style="${FONT}${style}">${escapeHtml(text)}</a>`
const row = (style: string, content: string) =>
  `<tr><td style="${FONT}${style}">${content}</td></tr>`
const heading = (text: string) =>
  row(
    'padding:28px 24px 4px;font-size:13px;font-weight:bold;color:#4337c9;border-top:1px solid #e5e7eb;',
    text
  )

const leadHtml = (contract: Contract, marketLink: MarketLink) => {
  const url = marketLink(contract)
  const move = getMove(contract)
  const answers = topAnswers(contract).slice(0, LEAD_ANSWERS)
  const odds = getOdds(contract)
  const oddsHtml =
    answers.length > 0
      ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${answers
          .map((a) => {
            const { label, value } = answerOdds(contract, a)
            return `<tr><td style="${FONT}padding:6px 12px 6px 0;font-size:16px;color:#1f2937;">${escapeHtml(
              label ?? ''
            )}</td><td align="right" style="${FONT}padding:6px 0;font-size:18px;font-weight:bold;color:#111827;white-space:nowrap;">${value}</td></tr>`
          })
          .join('')}</table>`
      : odds
      ? `<span style="font-size:34px;font-weight:bold;color:#111827;">${escapeHtml(
          odds.value
        )}</span>`
      : ''
  return [
    row(
      'padding:20px 24px 0;',
      link(
        url,
        'font-size:24px;line-height:31px;font-weight:bold;color:#111827;text-decoration:none;',
        contract.question
      )
    ),
    oddsHtml && row('padding:14px 24px 0;', oddsHtml),
    move && row('padding:8px 24px 0;font-size:15px;', moveHtml(move)),
    row(
      'padding:8px 24px 0;font-size:14px;color:#6b7280;',
      getDetails(contract)
    ),
    row(
      'padding:18px 24px 28px;',
      link(
        url,
        'display:inline-block;padding:13px 22px;background:#4337c9;border-radius:6px;font-size:16px;font-weight:bold;color:#ffffff;text-decoration:none;',
        'Make your prediction'
      )
    ),
  ]
    .filter(Boolean)
    .join('')
}

const moveText = ({ label, from, to }: Move) =>
  `${label ? `${label}: ` : ''}${to > from ? 'Up' : 'Down'} from ${percent(
    from
  )} to ${percent(to)} this week`

const moveHtml = (move: Move) =>
  `<span style="font-weight:bold;color:${
    move.to > move.from ? '#0f766e' : '#b91c1c'
  };">${move.to > move.from ? '&#9650;' : '&#9660;'} ${escapeHtml(
    moveText(move)
  )}</span>`

const itemHtml = (
  contract: Contract,
  summary: string,
  marketLink: MarketLink
) =>
  row(
    'padding:14px 24px 0;',
    `${link(
      marketLink(contract),
      'font-size:17px;line-height:23px;font-weight:bold;color:#111827;text-decoration:underline;',
      contract.question
    )}<div style="padding-top:4px;font-size:15px;line-height:21px;color:#374151;">${summary}</div><div style="padding-top:2px;font-size:13px;color:#6b7280;">${getDetails(
      contract
    )}</div>`
  )

const oddsText = (contract: Contract) => {
  const odds = getOdds(contract)
  return odds ? (odds.label ? `${odds.label}: ${odds.value}` : odds.value) : ''
}

// The lead is also the subject, so it should fit there with its odds, and
// ideally have news. After it come markets that moved this week, then the
// rest. Each group keeps the order given, which is best first.
export const getTrendingEmailSections = (contracts: Contract[]) => {
  const fits = contracts.filter(getSubjectWithOdds)
  const lead = fits.find(getMove) ?? fits[0] ?? contracts[0]
  const rest = contracts.filter((c) => c !== lead)
  const moved = rest.filter((c) => getMove(c)).slice(0, MAX_MOVES)
  const more = rest.filter((c) => !moved.includes(c)).slice(0, MAX_MORE)
  return { lead, moved, more }
}

export const getTrendingEmail = (
  contracts: Contract[],
  unsubscribeUrl: string,
  // Used for every link to a market, so visits can be counted from it.
  marketLink: MarketLink = contractUrl
) => {
  const { lead, moved, more } = getTrendingEmailSections(contracts)
  const others = [...moved, ...more]
  const preview = others
    .slice(0, 2)
    .map((c) => c.question)
    .join(' · ')

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>This week on Manifold</title>
</head>
<body style="margin:0;padding:0;background:#f4f4f4;">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;">${escapeHtml(
    preview
  )}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f4;"><tr><td align="center" style="padding:16px 8px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:8px;text-align:left;">
${row(
  'padding:20px 24px 0;',
  `<a href="https://manifold.markets" target="_blank"><img src="https://manifold.markets/logo-banner.png" alt="Manifold" width="170" style="display:block;border:0;width:170px;height:auto;"></a>`
)}
${leadHtml(lead, marketLink)}
${
  moved.length > 0
    ? heading('What changed this week') +
      moved
        .map((c) => itemHtml(c, moveHtml(getMove(c)!), marketLink))
        .join('') +
      row('padding:0 0 28px;', '')
    : ''
}
${
  more.length > 0
    ? heading('Where would you put these?') +
      more
        .map((c) => itemHtml(c, escapeHtml(oddsText(c)), marketLink))
        .join('') +
      row('padding:0 0 28px;', '')
    : ''
}
${row(
  'padding:20px 24px;font-size:13px;line-height:19px;color:#6b7280;border-top:1px solid #e5e7eb;',
  `Manifold is free to play with play money. You get this on Mondays because trending market emails are on in your settings. ${link(
    unsubscribeUrl,
    'font-size:13px;color:#6b7280;text-decoration:underline;',
    'Unsubscribe'
  )}`
)}
</table>
</td></tr></table>
</body>
</html>`

  const textItem = (c: Contract) => {
    const move = getMove(c)
    return [c.question, move ? moveText(move) : oddsText(c), marketLink(c)]
      .filter(Boolean)
      .join('\n')
  }
  const text = [
    textItem(lead),
    moved.length > 0 && 'WHAT CHANGED THIS WEEK',
    ...moved.map(textItem),
    more.length > 0 && 'WHERE WOULD YOU PUT THESE?',
    ...more.map(textItem),
    `Unsubscribe: ${unsubscribeUrl}`,
  ]
    .filter(Boolean)
    .join('\n\n')

  return { subject: getSubjectWithOdds(lead) ?? lead.question, html, text }
}
