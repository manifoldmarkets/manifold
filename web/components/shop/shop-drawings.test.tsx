import assert from 'node:assert/strict'
import { test } from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { DAY_MS, WEEK_MS } from 'common/util/time'
import * as apiGetter from 'web/hooks/use-api-getter'
import { ExplainerPanel } from '../explainer-panel'
import { ShopDrawings } from './shop-drawings'

const now = Date.UTC(2026, 11, 20)
const live = now + DAY_MS
const archived = now - WEEK_MS
const recent = archived + 1

function renderDrawings(prizeClose: number, charityClose: number) {
  return renderToStaticMarkup(
    <ShopDrawings
      loading={false}
      prize={{
        sweepstakes: {
          sweepstakesNum: 1,
          name: 'Prize',
          closeTime: prizeClose,
          createdTime: now - 30 * DAY_MS,
          prizes: [{ rank: 1, amountUsdc: 500, label: 'First' }],
          winningTicketIds: null,
          announcementSent: false,
        },
        totalTickets: 123,
        userStats: [],
      }}
      charity={{
        giveaway: {
          giveawayNum: 1,
          name: 'Charity',
          closeTime: charityClose,
          createdTime: now - 30 * DAY_MS,
          prizeAmountUsd: 250,
          winningTicketId: charityClose <= now ? 'winner' : null,
        },
        totalTickets: 99,
        winningCharity: 'Example charity',
        charityStats: [],
      }}
    />
  )
}

test('a full drawing always precedes the compact results link', (t) => {
  t.mock.method(Date, 'now', () => now)
  const charity = renderDrawings(archived, live)
  assert.match(
    charity,
    /href="\/charity".*View giveaway.*href="\/prize".*Ended/
  )
  assert.doesNotMatch(charity, /\$500|Results pending/)
  const prize = renderDrawings(live, archived - DAY_MS)
  assert.match(prize, /href="\/prize".*Enter drawing.*href="\/charity".*Ended/)
  assert.doesNotMatch(prize, /\$250|Example charity/)
  assert.match(renderDrawings(Date.UTC(2025, 11, 28), live), /Ended .*2025/)
})

test('both results stay full until seven days after close, even without a winner', (t) => {
  t.mock.method(Date, 'now', () => now)
  const ended = renderDrawings(now, recent)
  assert.match(ended, /Results pending.*Example charity/)
  assert.doesNotMatch(ended, /Time left/)
  const both = renderDrawings(archived, archived)
  assert.match(both, /href="\/prize".*Ended.*href="\/charity".*Ended/)
  assert.doesNotMatch(both, /Entries|Time left|pending|Example charity/)
  assert.match(renderDrawings(live, live), /Enter drawing.*View giveaway/)
})

test('the cash explainer follows the prize cutoff and never advertises entry after close', (t) => {
  t.mock.method(Date, 'now', () => now)
  let closeTime: number | undefined
  t.mock.method(apiGetter, 'useAPIGetter', () => ({
    data: closeTime === undefined ? undefined : { sweepstakes: { closeTime } },
  }))
  const render = () =>
    renderToStaticMarkup(
      <ExplainerPanel showWhatIsManifold={false} showAccuracy={false} />
    )
  assert.doesNotMatch(render(), /cash prizes/)
  closeTime = live
  assert.match(render(), /cash prizes.*Enter the current prize drawing/)
  closeTime = recent
  assert.match(render(), /cash prizes.*View the latest prize drawing/)
  closeTime = archived
  assert.doesNotMatch(render(), /cash prizes/)
  assert.match(render(), /Why use play money/)
})
